import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { WhatsAppMessage } from '../database/entities';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import { env } from '../config/env';
import { zernio } from './zernio.client';

const WA_EVENT = 'whatsapp.message';

/** Hook for features that react to inbound texts (e.g. password reset). Return true if handled. */
export type InboundHandler = (contact: string, text: string) => Promise<boolean>;

@Injectable()
export class WhatsAppService {
  private readonly logger = new Logger('WhatsApp');
  private readonly inboundHandlers: InboundHandler[] = [];

  /** Register a handler run on every inbound text (after it is stored). */
  onInbound(handler: InboundHandler) { this.inboundHandlers.push(handler); }

  private async dispatchInbound(contact: string, text: string) {
    for (const h of this.inboundHandlers) {
      try { if (await h(contact, text)) return; } catch (e: any) { this.logger.error(`inbound handler failed: ${e.message}`); }
    }
  }

  constructor(
    @InjectRepository(WhatsAppMessage) private readonly messages: Repository<WhatsAppMessage>,
    private readonly realtime: RealtimeGateway,
  ) {}

  /** Plain international number (digits only, no +/spaces) — Zernio and Evolution both want this. */
  private normalize(num: string): string {
    return (num || '').replace(/\D/g, '');
  }

  private dto(m: WhatsAppMessage) {
    return {
      id: m.id,
      direction: m.direction,
      contact: m.contact,
      body: m.body,
      status: m.status,
      at: m.createdAt,
    };
  }

  /** Send a WhatsApp text (Zernio by default, Evolution as fallback), persisting the outbound record either way. */
  async send(to: string, text: string, driverId?: string) {
    const contact = this.normalize(to);
    if (!contact) throw new BadRequestException('Recipient number required');
    if (!text?.trim()) throw new BadRequestException('Message text required');

    let status = 'sent';
    let providerMessageId: string | undefined;
    let raw: Record<string, any> | undefined;

    if (env.notify.whatsappTransport === 'zernio') {
      const r = await zernio.sendText(contact, text);
      status = r.status;
      providerMessageId = r.messageId;
      raw = { provider: 'zernio', via: r.via, conversationId: r.conversationId, error: r.error };
      if (r.status === 'skipped') this.logger.warn(`Zernio key missing; not sending to ${contact}`);
    } else {
      ({ status, providerMessageId } = await this.sendEvolution(contact, text));
      raw = { provider: 'evolution' };
    }

    const saved = await this.messages.save(
      this.messages.create({ direction: 'out', contact, body: text, status, providerMessageId, driverId, raw }),
    );
    this.realtime.emitOps(WA_EVENT, this.dto(saved));
    return this.dto(saved);
  }

  private async sendEvolution(contact: string, text: string): Promise<{ status: string; providerMessageId?: string }> {
    const { url, key, instance } = env.notify.evolution;
    if (!key) {
      this.logger.warn(`Evolution API key missing; not sending to ${contact}`);
      return { status: 'skipped' };
    }
    try {
      const res = await fetch(`${url}/message/sendText/${encodeURIComponent(instance)}`, {
        method: 'POST',
        headers: { apikey: key, 'Content-Type': 'application/json' },
        body: JSON.stringify({ number: contact, text }),
      });
      if (!res.ok) {
        this.logger.error(`Evolution send → ${res.status} ${await res.text().catch(() => '')}`);
        return { status: 'failed' };
      }
      const body: any = await res.json().catch(() => ({}));
      return { status: 'sent', providerMessageId: body?.key?.id ?? body?.message?.key?.id };
    } catch (e: any) {
      this.logger.error(`Evolution send failed: ${e.message}`);
      return { status: 'failed' };
    }
  }

  /** Inbound webhook: Zernio (event + message) or Evolution (data) payloads. */
  async handleWebhook(payload: any) {
    if (typeof payload?.event === 'string' && payload.message && !payload.data) return this.handleZernio(payload);
    return this.handleEvolution(payload);
  }

  /** Zernio v1 webhook: message.received (inbound) + delivery status events. */
  private async handleZernio(p: any) {
    const m = p.message ?? {};
    if (p.event === 'message.received' && m.direction !== 'outgoing') {
      const contact = this.normalize(m.sender?.phoneNumber ?? m.sender?.id ?? '');
      if (!contact) return { received: 0, ignored: 'no-sender' };
      zernio.rememberConversation(contact, m.conversationId ?? p.conversation?.id);
      const providerMessageId = m.platformMessageId ?? m.id;
      if (providerMessageId && (await this.messages.findOne({ where: { providerMessageId, direction: 'in' } }))) {
        return { received: 0, duplicate: true };
      }
      const body = m.text ?? (m.attachments?.length ? `[${m.attachments.map((x: any) => x.type ?? 'attachment').join(', ')}]` : '');
      const saved = await this.messages.save(
        this.messages.create({ direction: 'in', contact, body, status: 'received', providerMessageId, raw: p }),
      );
      this.realtime.emitOps(WA_EVENT, this.dto(saved));
      this.logger.log(`inbound WhatsApp (Zernio) from ${contact}: ${String(body).slice(0, 60)}`);
      if (m.text) await this.dispatchInbound(contact, m.text);
      return { received: 1 };
    }
    const statusMap: Record<string, string> = { 'message.delivered': 'delivered', 'message.read': 'read', 'message.failed': 'failed' };
    const next = statusMap[p.event];
    const id = m.platformMessageId ?? m.messageId ?? m.id;
    if (next && id) {
      const row = await this.messages.findOne({ where: { providerMessageId: id, direction: 'out' } });
      if (row) {
        row.status = next;
        if (next === 'failed') row.raw = { ...(row.raw ?? {}), error: m.error ?? p.error };
        const saved = await this.messages.save(row);
        this.realtime.emitOps(WA_EVENT, this.dto(saved));
        return { updated: 1, status: next };
      }
    }
    return { received: 0, ignored: p.event };
  }

  /** Ingest an Evolution webhook event (messages.upsert), persisting inbound texts. */
  private async handleEvolution(payload: any) {
    const data = payload?.data;
    if (!data) return { received: 0, ignored: payload?.event ?? 'no-data' };

    const items = Array.isArray(data) ? data : [data];
    let received = 0;
    for (const it of items) {
      if (!it?.key || it.key.fromMe) continue; // skip echoes of our own sends
      const contact = this.normalize(String(it.key.remoteJid ?? '').split('@')[0]);
      if (!contact) continue;
      const msg = it.message ?? {};
      const body =
        msg.conversation ??
        msg.extendedTextMessage?.text ??
        msg.imageMessage?.caption ??
        msg.videoMessage?.caption ??
        '';

      const saved = await this.messages.save(
        this.messages.create({
          direction: 'in',
          contact,
          body,
          status: 'received',
          providerMessageId: it.key.id,
          raw: it,
        }),
      );
      this.realtime.emitOps(WA_EVENT, this.dto(saved));
      this.logger.log(`inbound WhatsApp from ${contact}: ${body?.slice(0, 60)}`);
      if (body) await this.dispatchInbound(contact, body);
      received++;
    }
    return { received };
  }

  async list(limit = 100) {
    const rows = await this.messages.find({ order: { createdAt: 'DESC' }, take: limit });
    return rows.map((m) => this.dto(m));
  }

  /** Register this API's inbound webhook with the active provider (admin helper). */
  async registerWebhook(apiBaseUrl: string) {
    const webhookUrl = `${apiBaseUrl.replace(/\/$/, '')}/api/integrations/whatsapp/webhook?token=${env.notify.whatsappWebhookToken}`;
    if (env.notify.whatsappTransport === 'zernio') {
      if (!zernio.enabled) throw new BadRequestException('Zernio API key not configured');
      const accountId = await zernio.accountId();
      const existing = await zernio.request('GET', '/webhooks/settings');
      const mine = (existing.json?.webhooks ?? []).find((w: any) => w.name === 'PasarEx LM');
      const body = {
        name: 'PasarEx LM',
        url: webhookUrl,
        events: ['message.received', 'message.delivered', 'message.read', 'message.failed'],
        accountIds: [accountId],
        isActive: true,
      };
      const r = mine
        ? await zernio.request('PUT', '/webhooks/settings', { _id: mine._id, ...body })
        : await zernio.request('POST', '/webhooks/settings', body);
      return { ok: r.ok, status: r.status, webhookUrl, provider: 'zernio', response: r.json };
    }
    const { url, key, instance } = env.notify.evolution;
    if (!key) throw new BadRequestException('Evolution API key not configured');
    const res = await fetch(`${url}/webhook/set/${encodeURIComponent(instance)}`, {
      method: 'POST',
      headers: { apikey: key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ webhook: { enabled: true, url: webhookUrl, events: ['MESSAGES_UPSERT'] } }),
    }).catch((e) => {
      throw new BadRequestException(`Evolution webhook set failed: ${e.message}`);
    });
    return { ok: res.ok, status: res.status, webhookUrl, provider: 'evolution' };
  }
}
