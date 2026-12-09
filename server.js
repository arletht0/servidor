require("dotenv").config();
const express = require("express");
const Stripe = require("stripe");
const { createHash, timingSafeEqual } = require("node:crypto");

const app = express();
const env = process.env;
const stripe = env.STRIPE_SECRET_KEY?.startsWith("sk_test_") ? Stripe(env.STRIPE_SECRET_KEY) : null;
const paypalUrl = "https://api-m.sandbox.paypal.com";
const conektaUrl = "https://api.conekta.io";
const catalog = new Map([
    ["mensual", ["PLAN", "Plan mensual", 4900]],
    ["anual", ["PLAN", "Plan anual", 39900]],
    ["Luz", ["SERVICIO", "Luz", 48250]],
    ["Agua", ["SERVICIO", "Agua", 21500]],
    ["Gas", ["SERVICIO", "Gas", 38990]],
    ["Internet", ["SERVICIO", "Internet", 39900]],
]);

function error(status, message) {
    return Object.assign(new Error(message), { status });
}

async function json(url, options, service) {
    const response = await fetch(url, { ...options, signal: AbortSignal.timeout(15000) });
    if (response.status === 204) return {};
    const result = await response.json().catch(() => null);
    if (!response.ok) {
        console.error(service, response.status, result?.code ?? result?.name ?? "");
        throw error(502, `Error comunicándose con ${service} (HTTP ${response.status}).`);
    }
    return result;
}

function supabase(path, body, token = env.SUPABASE_SERVICE_ROLE_KEY) {
    if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) {
        throw error(503, "Configura Supabase en el archivo .env del backend.");
    }
    return json(env.SUPABASE_URL.replace(/\/$/, "") + path, {
        method: body === undefined ? "GET" : "POST",
        headers: {
            apikey: env.SUPABASE_SERVICE_ROLE_KEY,
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
            Prefer: "resolution=ignore-duplicates,return=representation",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
    }, "Supabase");
}

async function user(req, res, next) {
    const token = req.get("authorization")?.match(/^Bearer (\S+)$/i)?.[1];
    if (!token) throw error(401, "Vuelve a iniciar sesión para continuar.");
    try {
        req.user = await supabase("/auth/v1/user", undefined, token);
    } catch (err) {
        if (err.status !== 502) throw err;
        throw error(401, "No se pudo validar la sesión. Vuelve a iniciar sesión.");
    }
    if (!req.user.id) throw error(401, "Sesión inválida.");
    next();
}

async function paypalToken() {
    if (!env.PAYPAL_CLIENT_ID || !env.PAYPAL_CLIENT_SECRET) {
        throw error(503, "Configura las credenciales de PayPal Sandbox.");
    }
    const basic = Buffer.from(`${env.PAYPAL_CLIENT_ID}:${env.PAYPAL_CLIENT_SECRET}`).toString("base64");
    const result = await json(`${paypalUrl}/v1/oauth2/token`, {
        method: "POST",
        headers: { Authorization: `Basic ${basic}`, "Content-Type": "application/x-www-form-urlencoded" },
        body: "grant_type=client_credentials",
    }, "PayPal");
    return result.access_token;
}

function paypal(path, token, body, requestId) {
    const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    if (requestId) headers["PayPal-Request-Id"] = requestId;
    return json(`${paypalUrl}/v2/checkout/orders${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
    }, "PayPal");
}

function conekta(path, body) {
    if (!env.CONEKTA_SANDBOX_KEY) {
        throw error(503, "Configura una clave privada de prueba de Conekta.");
    }
    return json(conektaUrl + path, {
        method: body === undefined ? "GET" : "POST",
        headers: {
            Accept: "application/vnd.conekta-v2.3.0+json",
            Authorization: "Bearer " + env.CONEKTA_SANDBOX_KEY,
            "Content-Type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
    }, "Conekta");
}

function stripeClient() {
    if (!stripe) throw error(503, "Configura STRIPE_SECRET_KEY con una clave de prueba.");
    return stripe;
}

function paymentsQuery(filters) {
    const query = new URLSearchParams(filters);
    return "/rest/v1/pagos?" + query.toString();
}

async function approve(payment) {
    await supabase("/rest/v1/rpc/housesync_aprobar_pago", {
        p_metodo: payment.metodo,
        p_proveedor_id: payment.proveedor_id,
    });
}

async function check(payment) {
    if (payment.estado !== "pendiente") return payment.estado;
    const id = encodeURIComponent(payment.proveedor_id);
    const cents = Math.round(Number(payment.monto) * 100);
    let paid = false;
    if (payment.metodo === "TARJETA") {
        const charge = await stripeClient().paymentIntents.retrieve(payment.proveedor_id);
        paid = charge.status === "succeeded" && !charge.livemode &&
            charge.currency === "mxn" && charge.amount_received === cents;
    } else if (payment.metodo === "PAYPAL") {
        const token = await paypalToken();
        let order = await paypal("/" + id, token);
        if (order.status === "APPROVED") {
            try {
                order = await paypal(`/${id}/capture`, token, {}, `capture-${payment.proveedor_id}`);
            } catch (err) {
                order = await paypal("/" + id, token);
                if (order.status !== "COMPLETED") throw err;
            }
        }
        const captures = order.purchase_units?.flatMap(unit => unit.payments?.captures ?? []) ?? [];
        paid = order.status === "COMPLETED" && captures.some(capture =>
            capture.status === "COMPLETED" && capture.amount?.currency_code === "MXN" &&
            Math.round(Number(capture.amount.value) * 100) === cents
        );
    } else if (payment.metodo === "CONEKTA") {
        const order = await conekta("/orders/" + id);
        paid = order.livemode === false && order.payment_status === "paid" &&
            order.currency?.toUpperCase() === "MXN" && order.amount === cents;
    }
    if (!paid) return "pendiente";
    await approve(payment);
    return "aprobado";
}

app.post("/webhooks/stripe", express.raw({ type: "application/json" }), async (req, res) => {
    if (!env.STRIPE_WEBHOOK_SECRET) throw error(404, "Webhook no configurado.");
    let event;
    try {
        event = stripeClient().webhooks.constructEvent(req.body, req.get("stripe-signature"), env.STRIPE_WEBHOOK_SECRET);
    } catch {
        throw error(400, "Firma de Stripe inválida.");
    }
    if (event.type === "payment_intent.succeeded" && !event.livemode) {
        const [payment] = await supabase(paymentsQuery({
            metodo: "eq.TARJETA", proveedor_id: "eq." + event.data.object.id,
        }));
        if (payment) await check(payment);
    }
    res.json({ ok: true });
});

app.use(express.json({ limit: "32kb" }));
app.get("/salud", (_, res) => res.json({ ok: true }));
app.get("/paypal/volver", (_, res) => res.type("text").send("Vuelve a HouseSync y toca Consultar estado."));
app.get("/paypal/cancelar", (_, res) => res.type("text").send("Pago cancelado. Puedes volver a HouseSync."));
app.get("/conekta/volver", (_, res) => res.type("text").send("Vuelve a HouseSync y toca Consultar estado."));
app.get("/conekta/cancelar", (_, res) => res.type("text").send("Puedes volver a HouseSync para consultar el estado."));

app.post("/webhooks/conekta/:token", async (req, res) => {
    const expected = Buffer.from(env.CONEKTA_WEBHOOK_TOKEN ?? "");
    const received = Buffer.from(req.params.token);
    if (!expected.length || received.length !== expected.length || !timingSafeEqual(received, expected)) {
        throw error(404, "Webhook no configurado.");
    }
    const id = req.body?.data?.object?.id;
    if (req.body?.type === "order.paid" && typeof id === "string" && /^ord_[a-zA-Z0-9]+$/.test(id)) {
        const [payment] = await supabase(paymentsQuery({ metodo: "eq.CONEKTA", proveedor_id: "eq." + id }));
        if (payment) await check(payment);
    }
    res.json({ ok: true });
});

app.post("/pagos", user, async (req, res) => {
    const { producto, metodo, solicitud, telefono } = req.body ?? {};
    const item = catalog.get(producto);
    if (!item || !["TARJETA", "PAYPAL", "CONEKTA"].includes(metodo) ||
        typeof solicitud !== "string" || !/^[a-f0-9-]{36}$/.test(solicitud)) {
        throw error(400, "Datos de pago inválidos.");
    }
    const [categoria, concepto, cents] = item;
    const paypalRequestId = createHash("sha256").update(req.user.id + ":" + solicitud).digest("hex").slice(0, 32);
    let id;
    const result = {};
    if (metodo === "TARJETA") {
        if (!env.STRIPE_PUBLISHABLE_KEY?.startsWith("pk_test_")) {
            throw error(503, "Configura STRIPE_PUBLISHABLE_KEY con una clave de prueba.");
        }
        const intent = await stripeClient().paymentIntents.create({
            amount: cents, currency: "mxn",
automatic_payment_methods: { enabled: true, allow_redirects: "never" },
            description: concepto, metadata: { usuario_id: req.user.id },
        }, { idempotencyKey: `${req.user.id}-${solicitud}` });
        id = intent.id;
        result.clientSecret = intent.client_secret;
        result.publishableKey = env.STRIPE_PUBLISHABLE_KEY;
    } else if (metodo === "PAYPAL") {
        if (!env.PAYPAL_RETURN_BASE?.startsWith("https://")) {
            throw error(503, "Configura PAYPAL_RETURN_BASE con una URL HTTPS.");
        }
        const base = env.PAYPAL_RETURN_BASE.replace(/\/$/, "");
        const order = await paypal("", await paypalToken(), {
            intent: "CAPTURE",
            purchase_units: [{ description: concepto, amount: { currency_code: "MXN", value: (cents / 100).toFixed(2) } }],
            payment_source: { paypal: { experience_context: {
                user_action: "PAY_NOW", return_url: base + "/paypal/volver", cancel_url: base + "/paypal/cancelar",
            } } },
        }, paypalRequestId);
        id = order.id;
        result.approvalUrl = order.links?.find(link => ["payer-action", "approve"].includes(link.rel))?.href;
        if (!result.approvalUrl) throw error(502, "PayPal no devolvió la liga de aprobación.");
    } else {
        if (!req.user.email || typeof telefono !== "string" || !/^\d{10}$/.test(telefono)) {
            throw error(400, "Conekta requiere el correo de tu cuenta y un teléfono mexicano de 10 dígitos.");
        }
        if (!env.PAYPAL_RETURN_BASE?.startsWith("https://")) {
            throw error(503, "Configura PAYPAL_RETURN_BASE con la URL HTTPS del backend.");
        }
        const base = env.PAYPAL_RETURN_BASE.replace(/\/$/, "");
        const order = await conekta("/orders", {
            currency: "MXN",
            customer_info: { name: req.user.user_metadata?.nombre || "Cliente HouseSync", email: req.user.email, phone: telefono },
            line_items: [{ name: concepto, unit_price: cents, quantity: 1 }],
            checkout: {
                type: "HostedPayment",
                name: "HouseSync - " + concepto,
                success_url: base + "/conekta/volver",
                failure_url: base + "/conekta/cancelar",
                excluded_payment_methods: ["cash", "bank_transfer", "bnpl", "pay_by_bank", "google", "apple"],
            },
        });
        id = order.id;
        const url = order.checkout?.url;
        const link = URL.canParse(url) ? new URL(url) : null;
        if ((order.livemode ?? order.checkout?.livemode) !== false ||
            link?.protocol !== "https:" || !["pay.conekta.com", "pay.conektame.io"].includes(link.hostname)) {
            throw error(502, "Conekta no devolvió un enlace válido de prueba.");
        }
        result.approvalUrl = link.href;
    }
    if (!id) throw error(502, "El proveedor no devolvió un identificador.");
    await supabase("/rest/v1/pagos?on_conflict=metodo,proveedor_id", {
        usuario_id: req.user.id, categoria, concepto, monto: cents / 100, metodo,
        proveedor_id: id, plan_id: categoria === "PLAN" ? producto : null,
        estado: "pendiente", referencia: id,
        liga_aprobacion: result.approvalUrl ?? null,
        momento: new Date().toISOString(),
    });
    res.status(201).json({ ...result, id });
});

app.post("/pagos/consultar", user, async (req, res) => {
    const { metodo, id } = req.body ?? {};
    if (!["TARJETA", "PAYPAL", "CONEKTA"].includes(metodo) ||
        typeof id !== "string" || !/^[A-Za-z0-9_-]{1,100}$/.test(id)) {
        throw error(400, "Identificador de pago inválido.");
    }
    const [payment] = await supabase(paymentsQuery({
        usuario_id: "eq." + req.user.id, metodo: "eq." + metodo, proveedor_id: "eq." + id,
    }));
    if (!payment) throw error(404, "No se encontró ese pago.");
    res.json({ estado: await check(payment) });
});

app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    console.error(req.method, err.type || err.code || err.status || err.name);
    res.status(err.status ?? 500).json({ error: err.status ? err.message : "No se pudo procesar el pago." });
});

app.listen(4242, "0.0.0.0", () => console.log("HouseSync en el puerto 4242"));
