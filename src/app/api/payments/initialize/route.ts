// src/app/api/payments/initialize/route.ts
import { NextResponse, type NextRequest } from "next/server";
import { cookies } from "next/headers";
import { z } from "zod";
import { customAlphabet } from "nanoid";
import axios, { AxiosError } from "axios";
import { prisma } from "@/lib/prisma";
import { verifyAuthToken } from "@/lib/auth";

export const runtime = "nodejs";

const nanoid = customAlphabet("0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ", 14);

const BodySchema = z.object({
  orderId: z.string().uuid(),
});

type OrderForPayment = {
  id: string;
  userId: string | null;
  status: string;
  paymentStatus: string;
  totalAmountNgn: number;
  deliveryFeeNgn: number;
  orderNumber: string;
  paymentReference: string | null;
  deliveryQuoteId: string | null;
  deliveryQuoteExpiresAt: Date | null;
  marketClusterId: string | null;
};

type DeliveryQuoteForPayment = {
  id: string;
  userId: string | null;
  orderId: string | null;
  marketClusterId: string;
  status: string;
  quoteExpiresAt: Date;
  amountToChargeCustomerNgn: number;
};

function makePaymentReference() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `PAY-MAN-${y}${m}${day}-${nanoid()}`;
}

function getPaystackSecret() {
  const mode = process.env.PAYSTACK_MODE ?? "test";
  const secret =
    mode === "live"
      ? process.env.PAYSTACK_SECRET_KEY_LIVE
      : process.env.PAYSTACK_SECRET_KEY_TEST;

  if (!secret) throw new Error(`Missing Paystack secret key for mode: ${mode}`);
  return { secret, mode };
}

function configuredPaymentReturnUrl(orderId: string): string | undefined {
  const configured = process.env.MANNA_CUSTOMER_FRONTEND_URL?.trim();
  if (!configured) {
    if (process.env.MANNA_APP_ENV === "staging") {
      throw new Error("Staging payment return URL is not configured");
    }
    return undefined; // Existing dashboard callback remains the production fallback.
  }
  const origin = new URL(configured);
  if (origin.protocol !== "https:" || origin.username || origin.password ||
      origin.pathname !== "/" || origin.search || origin.hash) {
    throw new Error("MANNA_CUSTOMER_FRONTEND_URL must be an HTTPS origin without a path");
  }
  const callback = new URL("/user/payment-return", origin);
  callback.searchParams.set("order", orderId);
  return callback.toString();
}

// V4R2_RETRY_RECONCILIATION_MARKER
// Accept only Paystack's HTTPS hosted checkout; never redirect customers to
// a URL supplied by a client or an untrusted API response.
function safePaystackCheckoutUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const u = new URL(value);
    return u.protocol === "https:" && u.hostname === "checkout.paystack.com" &&
      !u.username && !u.password ? u.toString() : null;
  } catch { return null; }
}

async function validateDeliveryQuoteBeforePayment(order: OrderForPayment, userId: string) {
  if (!order.deliveryQuoteId) {
    throw new Error("Create a valid Kwik delivery quote before initializing payment");
  }

  const quote = (await prisma.deliveryQuote.findUnique({
    where: { id: order.deliveryQuoteId },
    select: {
      id: true,
      userId: true,
      orderId: true,
      marketClusterId: true,
      status: true,
      quoteExpiresAt: true,
      amountToChargeCustomerNgn: true,
    },
  })) as DeliveryQuoteForPayment | null;

  if (!quote) {
    throw new Error("Delivery quote not found. Request a new quote.");
  }

  if (quote.userId !== userId) {
    throw new Error("Delivery quote does not belong to this customer");
  }

  if (quote.orderId !== order.id) {
    throw new Error("Delivery quote is not locked to this order");
  }

  if (quote.status !== "USED") {
    throw new Error("Delivery quote is not locked for payment");
  }

  if (quote.quoteExpiresAt.getTime() <= Date.now()) {
    throw new Error("Delivery quote has expired. Request a new quote before payment.");
  }

  if (order.deliveryQuoteExpiresAt && order.deliveryQuoteExpiresAt.getTime() <= Date.now()) {
    throw new Error("Order delivery quote has expired. Request a new quote before payment.");
  }

  if (order.marketClusterId !== quote.marketClusterId) {
    throw new Error("Order market cluster does not match the delivery quote");
  }

  if (order.deliveryFeeNgn !== quote.amountToChargeCustomerNgn) {
    throw new Error("Order delivery fee no longer matches the Kwik quote");
  }
}

export async function POST(req: NextRequest) {
  try {
    const body = BodySchema.parse(await req.json());

    const cookieStore = await cookies();
    const token = cookieStore.get("manna_token")?.value;
    const decoded = token ? verifyAuthToken(token) : null;

    if (!decoded?.userId) {
      return NextResponse.json({ ok: false, message: "Unauthorized" }, { status: 401 });
    }

    const order = (await prisma.order.findUnique({
      where: { id: body.orderId },
      select: {
        id: true,
        userId: true,
        status: true,
        paymentStatus: true,
        totalAmountNgn: true,
        deliveryFeeNgn: true,
        orderNumber: true,
        paymentReference: true,
        deliveryQuoteId: true,
        deliveryQuoteExpiresAt: true,
        marketClusterId: true,
      },
    })) as OrderForPayment | null;

    if (!order) {
      return NextResponse.json({ ok: false, message: "Order not found" }, { status: 404 });
    }

    const isOwner = order.userId === decoded.userId;
    const isAdmin = decoded.role === "ADMIN";
    if (!isOwner && !isAdmin) {
      return NextResponse.json({ ok: false, message: "Forbidden" }, { status: 403 });
    }

    if (order.status !== "PENDING_PAYMENT" || order.paymentStatus !== "PENDING") {
      return NextResponse.json(
        { ok: false, message: "Order is not eligible for payment" },
        { status: 409 }
      );
    }

    if (!Number.isInteger(order.totalAmountNgn) || order.totalAmountNgn <= 0) {
      return NextResponse.json(
        { ok: false, message: "Order amount is invalid" },
        { status: 400 }
      );
    }

    await validateDeliveryQuoteBeforePayment(order, decoded.userId);

    const { secret, mode } = getPaystackSecret();
    if (process.env.MANNA_APP_ENV === "staging" && mode !== "test") {
      throw new Error("Staging must only initialize Paystack TEST payments");
    }

    // Never initialize the same reference twice. Reconcile a previous attempt
    // directly with Paystack, then ONLY resume its existing checkout session.
    // Unknown, failed, abandoned or successful-but-not-yet-webhooked attempts
    // NEVER cause a fresh charge or an automatic local PAID transition.
    if (order.paymentReference) {
      const priorReference = order.paymentReference;
      let verified: unknown;
      try {
        const response = await axios.get(
          `https://api.paystack.co/transaction/verify/${encodeURIComponent(priorReference)}`,
          { headers: { Authorization: `Bearer ${secret}` }, timeout: 12000 }
        );
        verified = response.data?.data;
      } catch {
        return NextResponse.json({
          ok: false, code: "PAYMENT_RECONCILIATION_REQUIRED",
          message: "This order has an earlier payment attempt that could not be checked. No new payment was started. Review its order status before trying again.",
          orderId: order.id,
        }, { status: 409 });
      }
      const transaction = verified as {
        reference?: unknown; status?: unknown; amount?: unknown;
        currency?: unknown; domain?: unknown;
      } | null;
      if (!transaction || transaction.reference !== priorReference ||
          transaction.amount !== order.totalAmountNgn * 100 ||
          transaction.currency !== "NGN" ||
          (mode === "test" && transaction.domain !== "test")) {
        return NextResponse.json({
          ok: false, code: "PAYMENT_RECONCILIATION_REQUIRED",
          message: "The earlier payment could not be matched safely to this order. No new payment was started.",
          orderId: order.id,
        }, { status: 409 });
      }
      if (transaction.status === "success") {
        return NextResponse.json({
          ok: false, code: "PAYMENT_AWAITING_WEBHOOK",
          message: "Paystack reports this payment as successful. We are awaiting secure order confirmation; do not pay again.",
          orderId: order.id,
        }, { status: 409 });
      }
      if (["pending", "ongoing", "processing"].includes(String(transaction.status))) {
        const saved = await prisma.paymentAttempt.findUnique({
          where: { reference: priorReference },
          select: { rawInit: true },
        });
        const value = saved?.rawInit;
        const details = value && typeof value === "object" && !Array.isArray(value)
          ? value as Record<string, unknown> : null;
        const url = safePaystackCheckoutUrl(details?.authorizationUrl);
        if (url) {
          return NextResponse.json({
            ok: true,
            resumed: true,
            payment: {
              orderId: order.id,
              orderNumber: order.orderNumber,
              amountNgn: order.totalAmountNgn,
              reference: priorReference,
              authorizationUrl: url,
              accessCode: typeof details?.accessCode === "string" ? details.accessCode : null,
            },
          });
        }
      }
      return NextResponse.json({
        ok: false, code: "PAYMENT_RECONCILIATION_REQUIRED",
        message: "This order already has a payment attempt. Please check its status; we will not start a duplicate charge.",
        orderId: order.id,
      }, { status: 409 });
    }

    // Validate callback configuration BEFORE reserving the order reference.
    const callbackUrl = configuredPaymentReturnUrl(order.id);
    // A conditional database claim allows only ONE concurrent initialization.
    const paymentReference = makePaymentReference();
    const claim = await prisma.order.updateMany({
      where: {
        id: order.id,
        status: "PENDING_PAYMENT",
        paymentStatus: "PENDING",
        paymentReference: null,
      },
      data: { paymentReference },
    });
    if (claim.count !== 1) {
      return NextResponse.json({
        ok: false, code: "PAYMENT_ATTEMPT_IN_PROGRESS",
        message: "A payment attempt may already be in progress. Check your order status rather than paying again.",
        orderId: order.id,
      }, { status: 409 });
    }

    const updated = {
      id: order.id,
      orderNumber: order.orderNumber,
      totalAmountNgn: order.totalAmountNgn,
      paymentReference,
      userId: order.userId,
    };

    const user = updated.userId
      ? await prisma.user.findUnique({
          where: { id: updated.userId },
          select: { email: true, phone: true },
        })
      : null;

    const email = user?.email && user.email.includes("@") ? user.email : "test@manna.com";

    const paystackRes = await axios.post(
      "https://api.paystack.co/transaction/initialize",
      {
        reference: updated.paymentReference,
        amount: updated.totalAmountNgn * 100,
        email,
        currency: "NGN",
        ...(callbackUrl ? { callback_url: callbackUrl } : {}),
        metadata: {
          orderId: updated.id,
          orderNumber: updated.orderNumber,
          deliveryQuoteId: order.deliveryQuoteId,
          mode,
        },
      },
      {
        headers: {
          Authorization: `Bearer ${secret}`,
          "Content-Type": "application/json",
        },
        timeout: 20000,
      }
    );

    const data = paystackRes.data?.data;
    const checkoutUrl = safePaystackCheckoutUrl(data?.authorization_url);
    if (!paystackRes.data?.status || !checkoutUrl ||
        (typeof data?.reference === "string" && data.reference !== paymentReference)) {
      throw new Error("Paystack checkout initialization requires reconciliation");
    }
    // Persist only a minimal checkout-resume record, not card details or keys.
    // If persistence fails, the order retains its reference and is fail-closed.
    await prisma.paymentAttempt.create({
      data: {
        orderId: updated.id,
        provider: "PAYSTACK",
        reference: paymentReference,
        status: "PENDING",
        amountNgn: updated.totalAmountNgn,
        currency: "NGN",
        rawInit: {
          authorizationUrl: checkoutUrl,
          accessCode: typeof data?.access_code === "string" ? data.access_code : null,
        },
      },
    });

    return NextResponse.json(
      {
        ok: true,
        payment: {
          orderId: updated.id,
          orderNumber: updated.orderNumber,
          amountNgn: updated.totalAmountNgn,
          reference: updated.paymentReference,
          authorizationUrl: data?.authorization_url,
          accessCode: data?.access_code,
        },
      },
      { status: 200 }
    );
  } catch (err: unknown) {
    if (axios.isAxiosError(err)) {
      const ax = err as AxiosError<{ message?: string; error?: string }>;
      const status = ax.response?.status ?? 400;
      const paystackMessage = ax.response?.data?.message ?? ax.response?.data?.error ?? ax.message;

      return NextResponse.json(
        { ok: false, message: `Paystack error: ${paystackMessage}` },
        { status }
      );
    }

    const message =
      err instanceof Error
        ? err.message
        : typeof err === "string"
          ? err
          : "Something went wrong";

    return NextResponse.json({ ok: false, message }, { status: 400 });
  }
}
