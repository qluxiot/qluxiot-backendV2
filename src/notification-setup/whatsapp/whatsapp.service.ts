import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { WhatsappAuth } from '../entities/whatsapp-auth.entity';
import { WASocket } from 'baileys';
import { loadEsm } from 'load-esm';
import pino from 'pino';
import * as qrcode from 'qrcode-terminal';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const QRCodeLib = require('qrcode');

export interface MessageEntry {
  id: string;
  from: string | null;
  text: string;
  timestamp: number;
}

export interface CheckNumberResult {
  exists: boolean | null;
  jid: string | null;
}

@Injectable()
export class WhatsappService implements OnModuleDestroy {
  private readonly logger = new Logger(WhatsappService.name);

  private baileys: typeof import('baileys');
  private cachedVersion: [number, number, number] | null = null;

  private sock: WASocket | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempts = 0;
  private readonly maxReconnectAttempts = 5;
  private qrGenerated = false;
  private lastQR: string | null = null;
  private lastQRDataUri: string | null = null;
  private connectedNumber: string | null = null;
  private messagesStore: MessageEntry[] = [];
  private messageIds = new Set<string>();
  private pendingMessages: Array<{
    number: string;
    message: string;
    resolve: (v: any) => void;
    reject: (e: any) => void;
    timeoutId?: NodeJS.Timeout;
  }> = [];

  private normalizeNumber(input: string) {
    if (!input) return '';
    const digits = String(input).replace(/\D/g, '');
    return digits;
  }

  constructor(
    @InjectRepository(WhatsappAuth)
    private readonly authRepo: Repository<WhatsappAuth>,
  ) {
    loadEsm<typeof import('baileys')>('baileys').then(async (module) => {
      this.baileys = module;
      this.connectToWhatsApp();    // i commented for production. to avoid restarting the server every time.
    });
  }

  async onModuleDestroy() {
    this.clearReconnectTimer();
    if (this.sock) {
      await this.sock.end(undefined);
      this.sock = null;
    }
  }

  private clearReconnectTimer() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private async cleanupSocket(logoutFirst = false) {
    if (!this.sock) return;
    if (logoutFirst) {
      try {
        await this.sock.logout();
        this.logger.log('🔓 Logged out from WhatsApp device.');
      } catch (e) {
        this.logger.warn(`Logout skipped/failed (socket may not be authenticated): ${e.message}`);
      }
    }
    try {
      this.sock.ev.removeAllListeners('connection.update');
      this.sock.ev.removeAllListeners('creds.update');
      this.sock.ev.removeAllListeners('messages.upsert');
      await this.sock.end(undefined);
    } catch (e) {
      this.logger.error('Error ending socket:', e.message);
    }
    this.sock = null;
  }

  private async clearDbAuth() {
    try {
      await this.authRepo.clear();
      this.logger.log('✅ Authentication data cleared successfully');
    } catch (error) {
      this.logger.error('❌ Error clearing auth data:', error.message);
    }
  }

  private async useTypeOrmAuthState() {
    const { initAuthCreds, BufferJSON } = this.baileys;
    
    let creds: any;
    const credsData = await this.authRepo.findOne({ where: { id: 'creds' } });
    if (credsData && credsData.value) {
      creds = JSON.parse(credsData.value, BufferJSON.reviver);
    } else {
      creds = initAuthCreds();
    }

    const saveCreds = async () => {
      await this.authRepo.save({ id: 'creds', value: JSON.stringify(creds, BufferJSON.replacer) });
    };

    const keys = {
      get: async (type: string, ids: string[]) => {
        const data: { [key: string]: any } = {};
        await Promise.all(
          ids.map(async id => {
            const dbId = `${type}-${id}`;
            let value = null;
            const record = await this.authRepo.findOne({ where: { id: dbId } });
            if (record && record.value) {
              value = JSON.parse(record.value, BufferJSON.reviver);
            }
            if (value) {
              data[id] = value;
            }
          })
        );
        return data;
      },
      set: async (data: any) => {
        const tasks: Promise<any>[] = [];
        for (const category in data) {
          for (const id in data[category]) {
            const value = data[category][id];
            const dbId = `${category}-${id}`;
            if (value) {
              tasks.push(this.authRepo.save({ id: dbId, value: JSON.stringify(value, BufferJSON.replacer) }));
            } else {
              tasks.push(this.authRepo.delete({ id: dbId }));
            }
          }
        }
        await Promise.all(tasks);
      }
    };

    return { state: { creds, keys }, saveCreds };
  }

  async connectToWhatsApp() {
    const { state, saveCreds } = await this.useTypeOrmAuthState();

    if (!this.cachedVersion) {
      const envVersion = process.env.WHATSAPP_WA_VERSION;
      if (envVersion) {
        const parts = envVersion.split(/[.,]/).map(Number);
        if (parts.length === 3 && parts.every((n) => !Number.isNaN(n))) {
          this.cachedVersion = parts as [number, number, number];
          this.logger.log(`Using WHATSAPP_WA_VERSION from env: ${this.cachedVersion.join('.')}`);
        }
      }
    }

    if (!this.cachedVersion) {
      const knownWorkingFallback: [number, number, number] = [2, 3000, 1056633114];
      try {
        const waVersion = await this.baileys.fetchLatestWaWebVersion();
        const v = waVersion?.version;
        if (v && v.join('.') !== '2.3000.1043857760') {
          this.cachedVersion = v;
          this.logger.log(`Cached latest WA Web version: ${this.cachedVersion.join('.')}`);
        } else {
          this.cachedVersion = knownWorkingFallback;
          this.logger.warn(`fetchLatestWaWebVersion returned stale/empty (${v?.join('.')}); using fallback: ${this.cachedVersion.join('.')}`);
        }
      } catch (e) {
        this.logger.warn(`fetchLatestWaWebVersion failed: ${e.message}; using fallback: ${knownWorkingFallback.join('.')}`);
        this.cachedVersion = knownWorkingFallback;
      }
    }
    
    let version: [number, number, number] = this.cachedVersion || [2, 3000, 1017539710];

    this.sock = this.baileys.makeWASocket({
      version,
      auth: state,
      printQRInTerminal: false,
      logger: pino({ level: 'silent' }),
      qrTimeout: 300000, // 5 minutes
    });

    this.sock.ev.on('creds.update', saveCreds);

    this.sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr && !this.qrGenerated) {
        this.logger.log('\n=== SCAN THIS QR CODE WITH WHATSAPP ===\n');
        qrcode.generate(qr, { small: true });
        this.logger.log(
          '\nOpen WhatsApp on your phone → Settings → Linked Devices → Link a Device\n',
        );
        this.lastQR = qr;
        this.qrGenerated = true;
        // Also generate a data URI so the frontend can render it as an <img>
        try {
          this.lastQRDataUri = await QRCodeLib.toDataURL(qr);
          this.logger.log('✅ QR data URI generated successfully.');
        } catch (e) {
          this.logger.warn('Failed to generate QR data URI:', e.message);
        }
      }

      if (connection === 'close') {
        const error = lastDisconnect?.error as any;
        const statusCode = error?.output?.statusCode;
        const isLoggedOut = statusCode === this.baileys.DisconnectReason.loggedOut;
        const shouldReconnect = !isLoggedOut && this.reconnectAttempts < this.maxReconnectAttempts;

        this.logger.log(`Connection closed. Status: ${statusCode}. Reconnecting: ${shouldReconnect}`);
        if (error) {
          this.logger.warn(`Disconnect details: ${error?.message || error}`);
        }

        await this.cleanupSocket(false);
        this.qrGenerated = false;

        if (statusCode === 405) {
          this.cachedVersion = null;
        }

        if (shouldReconnect) {
          const delay = Math.min(2000 * Math.pow(2, this.reconnectAttempts), 30000);
          this.reconnectAttempts++;
          this.logger.log(`🔄 Reconnecting in ${delay / 1000} seconds (attempt ${this.reconnectAttempts}/${this.maxReconnectAttempts})...`);
          this.clearReconnectTimer();
          this.reconnectTimer = setTimeout(() => this.connectToWhatsApp(), delay);
        } else if (isLoggedOut) {
          this.logger.log('⚠️  Logged out. Clearing authentication data...');
          this.reconnectAttempts = 0;
          this.clearDbAuth().then(() => {
            this.connectedNumber = null;
            this.lastQR = null;
            this.lastQRDataUri = null;
            this.clearReconnectTimer();
            this.reconnectTimer = setTimeout(() => {
              this.logger.log('🔄 Reconnecting to generate new QR code...');
              this.connectToWhatsApp();
            }, 2000);
          });
        } else {
          this.logger.error(`❌ Stopped reconnecting after ${this.maxReconnectAttempts} failed attempts (last status: ${statusCode}). Use Reset to try again.`);
        }
      } else if (connection === 'open') {
        this.logger.log('\n✅ Connected to WhatsApp Successfully!\n');
        this.reconnectAttempts = 0;
        this.clearReconnectTimer();
        this.connectedNumber = this.sock?.user?.id || null;
        this.lastQR = null;
        this.lastQRDataUri = null;
        this.qrGenerated = false;

        if (this.pendingMessages.length > 0) {
          const pending = [...this.pendingMessages];
          this.pendingMessages = [];
          for (const p of pending) {
            (async () => {
              try {
                const clean = this.normalizeNumber(p.number);
                const jid = p.number.includes('@s.whatsapp.net')
                  ? p.number
                  : `${clean}@s.whatsapp.net`;
                await this.sock?.sendMessage(jid, { text: p.message });
                if (p.timeoutId) clearTimeout(p.timeoutId);
                p.resolve({ success: true, sent: true });
              } catch (e) {
                if (p.timeoutId) clearTimeout(p.timeoutId);
                p.reject(e);
              }
            })();
          }
        }
      }
    });

    this.sock.ev.on('messages.upsert', async (m) => {
      const msg = m.messages[0];
      try {
        if (!msg.key.fromMe && m.type === 'notify') {
          let text: string | null = null;
          if (msg.message?.conversation) text = msg.message.conversation as string;
          else if (msg.message?.extendedTextMessage?.text)
            text = msg.message.extendedTextMessage.text as string;

          const from = msg.key.remoteJid || null;
          const id = msg.key.id || `${from}_${msg.messageTimestamp || Date.now()}`;
          const ts = msg?.messageTimestamp && Number(msg.messageTimestamp)
            ? Number(msg.messageTimestamp) * 1000
            : Date.now();

          if (!this.messageIds.has(id)) {
            const entry: MessageEntry = { id, from, text: text || '[media]', timestamp: ts };
            this.messagesStore.unshift(entry);
            this.messageIds.add(id);
            if (this.messagesStore.length > 200) {
              const removed = this.messagesStore.pop();
              if (removed?.id) this.messageIds.delete(removed.id);
            }
            this.logger.log('📩 Received message:', entry);
          }
        }
      } catch (e) {
        this.logger.error('Error processing incoming message:', e);
      }
    });
  }

  async sendMessage(number: string, message: string) {
    if (!this.sock) {
      this.logger.warn('WhatsApp socket not connected. Queuing message.');
      return new Promise((resolve, reject) => {
        const timeoutId = setTimeout(() => {
          this.pendingMessages = this.pendingMessages.filter(
            (p) => p.timeoutId !== timeoutId,
          );
          reject(new Error('Timed out waiting for WhatsApp connection'));
        }, 120000);

        this.pendingMessages.push({ number, message, resolve, reject, timeoutId });
      });
    }

    const cleanNumber = this.normalizeNumber(number);
    const formattedNumber = number.includes('@s.whatsapp.net')
      ? number
      : `${cleanNumber}@s.whatsapp.net`;

    await this.sock.sendMessage(formattedNumber, { text: message });
    this.logger.log(`✉️  Message sent to ${formattedNumber}`);

    return { success: true, message: 'Message sent successfully', to: formattedNumber, text: message };
  }

  getStatus() {
    return {
      connected: this.sock !== null,
      authenticated: this.qrGenerated === false && this.sock !== null,
      needsQR: this.qrGenerated,
      number: this.connectedNumber,
    };
  }

  getQR() {
    return {
      qr: this.lastQR,
      qrDataUri: this.lastQRDataUri,
    };
  }

  async logout() {
    if (this.sock) {
      await this.sock.logout();
      this.logger.log('🔓 Logging out from WhatsApp...');
      return { success: true, message: 'Logged out successfully. New QR code will be generated automatically.' };
    }
    return { success: false, message: 'Not connected.' };
  }

  async refreshQR() {
    this.logger.log('🔄 Force refreshing WhatsApp QR code...');
    this.clearReconnectTimer();
    this.reconnectAttempts = 0;
    await this.cleanupSocket(false);
    this.qrGenerated = false;
    this.lastQR = null;
    this.clearDbAuth().then(() => {
      this.reconnectTimer = setTimeout(() => this.connectToWhatsApp(), 2000);
    });
    return { success: true, message: 'WhatsApp QR code refresh initiated.' };
  }

  async reset() {
    this.logger.log('🔄 Resetting WhatsApp connection...');
    this.clearReconnectTimer();
    this.reconnectAttempts = 0;
    this.cachedVersion = null;
    await this.cleanupSocket(true);
    await this.clearDbAuth();
    this.qrGenerated = false;
    this.lastQR = null;
    this.lastQRDataUri = null;
    this.connectedNumber = null;
    this.reconnectTimer = setTimeout(() => this.connectToWhatsApp(), 2000);
    return { success: true, message: 'WhatsApp connection reset. Generating new QR code...' };
  }
}
