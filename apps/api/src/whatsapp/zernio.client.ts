import { Logger } from '@nestjs/common';
import { env } from '../config/env';

/**
 * Minimal Zernio (WhatsApp Cloud API) client — https://docs.zernio.com
 *
 * Meta rule: free-form text is only allowed inside the 24h customer-service
 * window (the driver messaged us in the last 24h). Otherwise a business-initiated
 * message must be an APPROVED template. So `sendText`:
 *   1. finds the driver's existing conversation and tries free text;
 *   2. if there is none / the window is closed, opens a conversation with the
 *      configured template, passing the whole text as its single {{1}} param.
 */
export interface ZernioSendResult {
  status: 'sent' | 'failed' | 'skipped';
  messageId?: string;
  conversationId?: string;
  via?: 'text' | 'template';
  error?: string;
}

const WINDOW_CLOSED = /131047|TEMPLATE_REQUIRED|24.?h|re-engagement|window/i;

export class ZernioClient {
  private readonly logger = new Logger('Zernio');
  private accountIdCache?: string;
  private readonly conversations = new Map<string, string>(); // phone digits → conversationId

  private get cfg() { return env.notify.zernio; }

  get enabled() { return !!this.cfg.key; }

  /** Digits only, with country code, no + (Zernio/Meta participant format). */
  static normalize(num: string) { return (num || '').replace(/\D/g, ''); }

  /** Meta template params may not contain newlines/tabs or 4+ consecutive spaces. */
  static templateParam(text: string) {
    return text.replace(/\s*[\r\n\t]+\s*/g, ' · ').replace(/ {4,}/g, ' ').trim().slice(0, 900);
  }

  async request(method: string, path: string, body?: unknown, idempotencyKey?: string) {
    const headers: Record<string, string> = { Authorization: `Bearer ${this.cfg.key}` };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
    const res = await fetch(`${this.cfg.baseUrl}${path}`, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    });
    const raw = await res.text();
    let json: any = {};
    try { json = raw ? JSON.parse(raw) : {}; } catch { /* non-JSON */ }
    return { ok: res.ok, status: res.status, json, raw };
  }

  /** The connected WhatsApp account (ZERNIO_ACCOUNT_ID, else auto-discovered). */
  async accountId(): Promise<string> {
    if (this.cfg.accountId) return this.cfg.accountId;
    if (this.accountIdCache) return this.accountIdCache;
    const r = await this.request('GET', '/accounts');
    const acct = (r.json?.accounts ?? []).find((a: any) => a.platform === 'whatsapp' && a.isActive !== false);
    if (!acct) throw new Error('No active WhatsApp account connected in Zernio');
    this.accountIdCache = acct._id as string;
    return this.accountIdCache;
  }

  rememberConversation(phone: string, conversationId?: string) {
    const p = ZernioClient.normalize(phone);
    if (p && conversationId) this.conversations.set(p, conversationId);
  }

  private async findConversation(accountId: string, phone: string): Promise<string | undefined> {
    const cached = this.conversations.get(phone);
    if (cached) return cached;
    const r = await this.request('GET', `/inbox/conversations?accountId=${accountId}&platform=whatsapp&limit=100`);
    for (const c of r.json?.data ?? []) {
      const pid = ZernioClient.normalize(c.participantId ?? c.participantUsername ?? '');
      if (pid) this.conversations.set(pid, c.id);
    }
    return this.conversations.get(phone);
  }

  async sendText(to: string, text: string): Promise<ZernioSendResult> {
    const phone = ZernioClient.normalize(to);
    if (!this.enabled) return { status: 'skipped', error: 'ZERNIO_API_KEY not set' };
    try {
      const accountId = await this.accountId();

      // 1) free text inside an open 24h window
      const conversationId = await this.findConversation(accountId, phone);
      let textError: string | undefined;
      if (conversationId) {
        const r = await this.request('POST', `/inbox/conversations/${conversationId}/messages`, { accountId, message: text });
        if (r.ok && r.json?.success !== false) {
          return { status: 'sent', via: 'text', conversationId, messageId: r.json?.data?.messageId };
        }
        textError = `${r.status} ${r.raw.slice(0, 300)}`;
        if (!WINDOW_CLOSED.test(r.raw)) {
          this.logger.error(`text send → ${textError}`);
          return { status: 'failed', via: 'text', conversationId, error: textError };
        }
      }

      // 2) business-initiated: approved template with the text as {{1}}
      const { template, templateLang } = this.cfg;
      if (!template) {
        return { status: 'failed', error: textError ?? 'No open 24h conversation and no ZERNIO_TEMPLATE configured' };
      }
      const r = await this.request('POST', '/inbox/conversations', {
        accountId,
        participantId: phone,
        templateName: template,
        templateLanguage: templateLang,
        templateParams: [ZernioClient.templateParam(text)],
      });
      if (r.ok && r.json?.success !== false) {
        const d = r.json?.data ?? {};
        this.rememberConversation(phone, d.conversationId);
        return { status: 'sent', via: 'template', conversationId: d.conversationId, messageId: d.messageId };
      }
      const error = `${r.status} ${r.raw.slice(0, 300)}`;
      this.logger.error(`template send → ${error}`);
      return { status: 'failed', via: 'template', error };
    } catch (e: any) {
      this.logger.error(`send failed: ${e.message}`);
      return { status: 'failed', error: e.message };
    }
  }
}

/** Shared instance (conversation cache is per-process). */
export const zernio = new ZernioClient();
