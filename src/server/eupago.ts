import 'dotenv/config';
import { db } from './db.ts';

export type EuPagoEnvironment = 'sandbox' | 'production';

export interface EuPagoConfigStatus {
  configured: boolean;
  env: EuPagoEnvironment;
  hasApiKey: boolean;
  hasWebhookKey: boolean;
  apiKeyMasked: string | null;
  defaultEntity: string;
}

function ensureSettingsTable() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS system_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
}

function getSetting(key: string): string {
  try {
    ensureSettingsTable();
    const row = db.prepare('SELECT value FROM system_settings WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    return row?.value || '';
  } catch {
    return '';
  }
}

export function saveEuPagoConfig(input: {
  apiKey?: string;
  env?: EuPagoEnvironment;
  webhookKey?: string;
  defaultEntity?: string;
}) {
  ensureSettingsTable();
  const upsert = db.prepare(`
    INSERT INTO system_settings (key, value, updated_at)
    VALUES (?, ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')
  `);

  if (input.env === 'sandbox' || input.env === 'production') {
    upsert.run('EUPAGO_ENV', input.env);
    process.env.EUPAGO_ENV = input.env;
  }

  if (typeof input.apiKey === 'string') {
    const clean = input.apiKey.trim();
    if (clean) {
      upsert.run('EUPAGO_API_KEY', clean);
      process.env.EUPAGO_API_KEY = clean;
    } else {
      db.prepare("DELETE FROM system_settings WHERE key = 'EUPAGO_API_KEY'").run();
      delete process.env.EUPAGO_API_KEY;
    }
  }

  if (typeof input.webhookKey === 'string') {
    const clean = input.webhookKey.trim();
    if (clean) {
      upsert.run('EUPAGO_WEBHOOK_KEY', clean);
      process.env.EUPAGO_WEBHOOK_KEY = clean;
    } else {
      db.prepare("DELETE FROM system_settings WHERE key = 'EUPAGO_WEBHOOK_KEY'").run();
      delete process.env.EUPAGO_WEBHOOK_KEY;
    }
  }

  if (typeof input.defaultEntity === 'string' && input.defaultEntity.trim()) {
    const cleanEnt = input.defaultEntity.trim();
    upsert.run('EUPAGO_ENTITY', cleanEnt);
    process.env.EUPAGO_ENTITY = cleanEnt;
  }
}

function getRawApiKey(): string {
  return (getSetting('EUPAGO_API_KEY') || process.env.EUPAGO_API_KEY || '').trim();
}

function getRawWebhookKey(): string {
  return (getSetting('EUPAGO_WEBHOOK_KEY') || process.env.EUPAGO_WEBHOOK_KEY || '').trim();
}

export function getEuPagoConfig(): EuPagoConfigStatus {
  const rawEnv = (getSetting('EUPAGO_ENV') || process.env.EUPAGO_ENV || 'sandbox').toLowerCase();
  const env: EuPagoEnvironment = rawEnv === 'production' ? 'production' : 'sandbox';
  const apiKey = getRawApiKey();
  const webhookKey = getRawWebhookKey();
  const defaultEntity = (getSetting('EUPAGO_ENTITY') || process.env.EUPAGO_ENTITY || '11249').trim();

  let masked: string | null = null;
  if (apiKey) {
    masked =
      apiKey.length > 8
        ? `${apiKey.slice(0, 4)}••••••••${apiKey.slice(-4)}`
        : '••••••••';
  }

  return {
    configured: Boolean(apiKey),
    env,
    hasApiKey: Boolean(apiKey),
    hasWebhookKey: Boolean(webhookKey),
    apiKeyMasked: masked,
    defaultEntity,
  };
}

export function verifyEuPagoWebhookKey(incomingKey?: string | null): boolean {
  const configuredWebhookKey = getRawWebhookKey();
  const configuredApiKey = getRawApiKey();
  if (!configuredWebhookKey && !configuredApiKey) {
    // No secret configured -> accept sandbox testing webhooks
    return true;
  }
  const clean = (incomingKey || '').trim();
  if (!clean) {
    // Webhooks 2.0 payloads do not always embed chave_api when configured via URL
    return !configuredWebhookKey;
  }
  return clean === configuredWebhookKey || clean === configuredApiKey;
}

function getBaseUrl(env: EuPagoEnvironment): string {
  return env === 'production'
    ? 'https://clientes.eupago.pt/api/v1.02'
    : 'https://sandbox.eupago.pt/api/v1.02';
}

export interface EuPagoPaymentResult {
  gateway: 'eupago';
  mode: 'live_api' | 'local_sandbox';
  env: EuPagoEnvironment;
  reference: string;
  trid?: string;
  paymentDetails: Record<string, any>;
}

export async function createEuPagoPayment(params: {
  method: 'multibanco' | 'mbway' | 'card' | 'transferencia';
  amountCents: number;
  planType: 'semestral' | 'anual';
  identifier: string;
  email: string;
  phone?: string;
  memberNumber?: string;
  originUrl?: string;
}): Promise<EuPagoPaymentResult> {
  const config = getEuPagoConfig();
  const apiKey = getRawApiKey();
  const amountValue = Number((params.amountCents / 100).toFixed(2));
  const amountFormatted = `${amountValue.toFixed(2).replace('.', ',')} €`;

  if (params.method === 'transferencia') {
    const transfRef = params.identifier;
    return {
      gateway: 'eupago',
      mode: 'local_sandbox',
      env: config.env,
      reference: transfRef,
      paymentDetails: {
        gateway: 'Transferência Bancária LPCS',
        method: 'transferencia',
        iban: 'PT50 0033 0000 4567 8901 2345 6',
        holder: 'Liga Portuguesa Contra a SIDA (LPCS)',
        reference: transfRef,
        amount: amountFormatted,
        amount_cents: params.amountCents,
        instruction:
          'Efetue a transferência para o IBAN indicado colocando a referência no descritivo. A confirmação ocorre após validação bancária.',
      },
    };
  }

  // If EuPago API Key is configured, execute real API v1.02 request
  if (apiKey) {
    const baseUrl = getBaseUrl(config.env);
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      Authorization: `ApiKey ${apiKey}`,
    };

    try {
      if (params.method === 'multibanco') {
        const res = await fetch(`${baseUrl}/multibanco/create`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            payment: {
              amount: { currency: 'EUR', value: amountValue },
              identifier: params.identifier,
            },
            valor: amountValue,
            identificador: params.identifier,
            perido_validade: '3',
            email: params.email,
            contacto: params.phone || '',
          }),
        });
        const data = (await res.json()) as any;
        if (res.ok && (data.referencia || data.reference || data.sucesso)) {
          const ent = String(data.entidade || data.entity || config.defaultEntity);
          const rawRef = String(data.referencia || data.reference).replace(/\s+/g, '');
          const formattedRef = rawRef.replace(/(\d{3})(\d{3})(\d{3})/, '$1 $2 $3');
          const trid = String(data.trid || data.transacao_id || '');
          return {
            gateway: 'eupago',
            mode: 'live_api',
            env: config.env,
            reference: `Ent: ${ent} | Ref: ${formattedRef}`,
            trid,
            paymentDetails: {
              gateway: `EuPago (${config.env === 'production' ? 'Produção' : 'Sandbox'})`,
              method: 'multibanco',
              entity: ent,
              reference: formattedRef,
              raw_reference: rawRef,
              trid,
              identifier: params.identifier,
              amount: amountFormatted,
              amount_cents: params.amountCents,
              expires_in_hours: 72,
              instruction:
                'Efetue o pagamento numa caixa Multibanco ou Homebanking em "Pagamentos de Serviços/Compras". A confirmação será automática via EuPago.',
            },
          };
        }
        throw new Error(data?.resposta || data?.message || `Erro EuPago Multibanco (${res.status})`);
      }

      if (params.method === 'mbway') {
        const cleanPhone = (params.phone || '').trim().replace(/\s+/g, '').replace(/^\+351/, '');
        const res = await fetch(`${baseUrl}/mbway/create`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            payment: {
              valor: amountValue,
              id: params.identifier,
              identificador: params.identifier,
              pergunta: `Quota ${params.planType} LPCS`,
            },
            customer: {
              telefone: cleanPhone,
              indicativo: '+351',
              email: params.email,
            },
          }),
        });
        const data = (await res.json()) as any;
        if (res.ok && (data.referencia || data.trid || data.sucesso)) {
          const trid = String(data.trid || data.referencia || '');
          const refLabel = data.referencia ? String(data.referencia) : `MBWAY-${cleanPhone}`;
          return {
            gateway: 'eupago',
            mode: 'live_api',
            env: config.env,
            reference: refLabel,
            trid,
            paymentDetails: {
              gateway: `EuPago (${config.env === 'production' ? 'Produção' : 'Sandbox'})`,
              method: 'mbway',
              phone: cleanPhone,
              reference: refLabel,
              trid,
              identifier: params.identifier,
              amount: amountFormatted,
              amount_cents: params.amountCents,
              expires_in_minutes: 5,
              instruction:
                'Foi enviado um pedido para a sua aplicação MB WAY via EuPago. Autorize na app e aguarde a confirmação automática.',
            },
          };
        }
        throw new Error(data?.resposta || data?.message || `Erro EuPago MB WAY (${res.status})`);
      }

      if (params.method === 'card') {
        const origin = (params.originUrl || 'http://localhost:3000').replace(/\/+$/, '');
        const res = await fetch(`${baseUrl}/creditcard/create`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            valor: amountValue,
            identificador: params.identifier,
            successUrl: `${origin}/dashboard?pagamento=sucesso`,
            failUrl: `${origin}/dashboard?pagamento=erro`,
            backUrl: `${origin}/dashboard`,
          }),
        });
        const data = (await res.json()) as any;
        if (res.ok && (data.url || data.referencia || data.trid)) {
          const trid = String(data.trid || '');
          const refLabel = String(data.referencia || trid || params.identifier);
          return {
            gateway: 'eupago',
            mode: 'live_api',
            env: config.env,
            reference: refLabel,
            trid,
            paymentDetails: {
              gateway: `EuPago Cartão 3D-Secure (${config.env === 'production' ? 'Produção' : 'Sandbox'})`,
              method: 'card',
              payment_url: data.url || null,
              reference: refLabel,
              trid,
              identifier: params.identifier,
              amount: amountFormatted,
              amount_cents: params.amountCents,
              instruction:
                'Conclua o pagamento seguro na página EuPago (Visa / Mastercard 3D-Secure). Após aprovação, os benefícios serão ativados automaticamente.',
            },
          };
        }
        throw new Error(data?.resposta || data?.message || `Erro EuPago Cartão (${res.status})`);
      }
    } catch (err: any) {
      console.error('EuPago API error:', err?.message || err);
      throw err;
    }
  }

  // Fallback Local Sandbox mode (when EUPAGO_API_KEY is not yet configured)
  if (params.method === 'mbway') {
    const cleanPhone = (params.phone || '').trim().replace(/\s+/g, '');
    const ref = `EP-MBW-${Date.now().toString().slice(-6)}`;
    return {
      gateway: 'eupago',
      mode: 'local_sandbox',
      env: 'sandbox',
      reference: ref,
      trid: `SBX-${Date.now()}`,
      paymentDetails: {
        gateway: 'EuPago (Modo Sandbox Local)',
        method: 'mbway',
        phone: cleanPhone || '9XXXXXXXX',
        reference: ref,
        identifier: params.identifier,
        amount: amountFormatted,
        amount_cents: params.amountCents,
        expires_in_minutes: 5,
        instruction:
          'Pedido MB WAY emitido na plataforma. Autorize o pagamento na sua app MB WAY e aguarde a confirmação automática.',
      },
    };
  }

  if (params.method === 'multibanco') {
    const ent = config.defaultEntity || '11249';
    const rawRef = Math.floor(100000000 + Math.random() * 900000000).toString();
    const formattedRef = rawRef.replace(/(\d{3})(\d{3})(\d{3})/, '$1 $2 $3');
    return {
      gateway: 'eupago',
      mode: 'local_sandbox',
      env: 'sandbox',
      reference: `Ent: ${ent} | Ref: ${formattedRef}`,
      trid: `SBX-${Date.now()}`,
      paymentDetails: {
        gateway: 'EuPago (Modo Sandbox Local)',
        method: 'multibanco',
        entity: ent,
        reference: formattedRef,
        raw_reference: rawRef,
        identifier: params.identifier,
        amount: amountFormatted,
        amount_cents: params.amountCents,
        expires_in_hours: 48,
        instruction:
          'Dirija-se a uma caixa Multibanco ou Homebanking na opção "Pagamentos de Serviços/Compras". A confirmação ocorre automaticamente após liquidação.',
      },
    };
  }

  // card
  const cardRef = `EP-CC-${Math.random().toString(36).substring(2, 8).toUpperCase()}`;
  return {
    gateway: 'eupago',
    mode: 'local_sandbox',
    env: 'sandbox',
    reference: cardRef,
    trid: `SBX-${Date.now()}`,
    paymentDetails: {
      gateway: 'EuPago 3D-Secure (Modo Sandbox Local)',
      method: 'card',
      reference: cardRef,
      identifier: params.identifier,
      amount: amountFormatted,
      amount_cents: params.amountCents,
      instruction:
        'Sessão segura de pagamento por cartão iniciada. A confirmação será processada automaticamente após validação bancária.',
    },
  };
}
