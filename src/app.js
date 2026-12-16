import axios from 'axios';
import crypto from 'node:crypto';
import 'dotenv/config';
import { Client, Collection, GatewayIntentBits } from 'discord.js';
import { REST } from '@discordjs/rest';
import express from 'express';
import cron from 'node-cron';

import config from './config/application.js';
import { initializeDatabase } from './utils/database.js';
import { getGuildConfig } from './services/config/guildConfig.js';
import { getServerCounters, saveServerCounters, updateCounter } from './services/serverstatsService.js';
import { logger, startupLog, shutdownLog } from './utils/logger.js';
import { checkBirthdays } from './services/birthdayService.js';
import { checkGiveaways } from './services/giveawayService.js';
import { loadCommands, registerCommands as registerSlashCommands } from './handlers/loaders/commandLoader.js';
import { runSafeTask, handleTaskError, ErrorCodes } from './utils/errorHandler.js';
import { initializeMusic } from './services/music/riffySetup.js';
import { shutdownMusic } from './services/music/playerHandler.js';
import pkg from '../package.json' with { type: 'json' };
import { EXPECTED_SCHEMA_VERSION, EXPECTED_SCHEMA_LABEL } from './config/database/schemaVersion.js';

const OAUTH_STATE_TTL = 10 * 60;
const OAUTH_SESSION_TTL = 7 * 24 * 60 * 60;
class TitanBot extends Client {
  constructor() {
    super({
      intents: [
        
        GatewayIntentBits.Guilds,                        
        GatewayIntentBits.GuildMembers,                 

        GatewayIntentBits.GuildMessages,                
        GatewayIntentBits.GuildMessageReactions,        
        GatewayIntentBits.MessageContent,               
        GatewayIntentBits.DirectMessages,

        GatewayIntentBits.GuildVoiceStates,             

        GatewayIntentBits.GuildBans,                    
      ],
    });

    this.config = config;
    this.commands = new Collection();
    this.events = new Collection();
    this.buttons = new Collection();
    this.selectMenus = new Collection();
    this.modals = new Collection();
    this.cooldowns = new Collection();
    this.db = null;
    this.rest = new REST({ version: '10' }).setToken(config.bot.token);
  }

  async start() {
    try {
      startupLog('Starting TitanBot...');
      await new Promise(resolve => setTimeout(resolve, 1000));
      
      startupLog('Initializing database...');
      const dbInstance = await initializeDatabase();
      this.db = dbInstance.db;

      // Check database status and report
      const dbStatus = this.db.getStatus();
      if (dbStatus.isDegraded) {
        logger.warn('');
        logger.warn('╔═══════════════════════════════════════════════════════╗');
        logger.warn('║ ⚠️  DATABASE RUNNING IN DEGRADED MODE                 ║');
        logger.warn('║                                                       ║');
        logger.warn('║ Connection: In-Memory Storage (PostgreSQL unavailable)║');
        logger.warn('║ Data Persistence: DISABLED - data lost on restart    ║');
        logger.warn('║ Action Required: Fix PostgreSQL and restart bot      ║');
        logger.warn('╚═══════════════════════════════════════════════════════╝');
        logger.warn('');
      } else {
        startupLog(`✅ Database Status: ${dbStatus.connectionType} (fully operational)`);
      }
      
      startupLog('Starting web server...');
      this.startWebServer();
      
      startupLog('Loading commands...');
      await loadCommands(this);
      startupLog(`Commands loaded: ${this.commands.size}`);
      
      startupLog('Loading handlers...');
      await this.loadHandlers();
      startupLog('Handlers loaded');

      initializeMusic(this);
      
      startupLog('Logging into Discord...');
      await this.login(this.config.bot.token);
      startupLog('Discord login successful');
      
      startupLog('Registering slash commands globally...');
      await this.registerCommands();
      startupLog('Slash commands registration complete');
      
      const databaseMode = dbStatus.isDegraded
        ? 'Optional in-memory mode (data resets after restart)'
        : 'Connected (persistent data enabled)';
      const handlerSummary = `${this.buttons.size} buttons, ${this.selectMenus.size} menus, ${this.modals.size} modals`;
      startupLog(
        `ONLINE ✅ | ${this.commands.size} commands loaded | ${handlerSummary} | Database: ${databaseMode}`
      );
      
      this.setupCronJobs();
    } catch (error) {
      logger.error('Failed to start bot:', error);
      process.exit(1);
    }
  }

  startWebServer() {
    
    const app = express();
    app.set('trust proxy', 1);
    const configuredPort = Number(this.config.api?.port || process.env.PORT || 3000);
    const maxPortRetryAttempts = Number(process.env.PORT_RETRY_ATTEMPTS || 5);
    const host = process.env.WEB_HOST || '0.0.0.0';
    const corsOrigin = this.config.api?.cors?.origin || '*';
    
    app.use((req, res, next) => {
      const allowedOrigins = Array.isArray(corsOrigin) ? corsOrigin : [corsOrigin];
      const origin = req.headers.origin;
      
      if (allowedOrigins.includes('*') || allowedOrigins.includes(origin)) {
        res.header('Access-Control-Allow-Origin', origin || '*');
      }
      res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');
      
      if (req.method === 'OPTIONS') {
        return res.sendStatus(200);
      }
      next();
    });

    const requestCounts = new Map();
    const windowMs = this.config.api?.rateLimit?.windowMs || 60000;
    const maxRequests = this.config.api?.rateLimit?.max || 100;
    
    app.use((req, res, next) => {
      const ip = req.ip;
      const now = Date.now();
      const windowStart = now - windowMs;
      
      if (!requestCounts.has(ip)) {
        requestCounts.set(ip, []);
      }
      
      const times = requestCounts.get(ip).filter(t => t > windowStart);
      
      if (times.length >= maxRequests) {
        return res.status(429).json({ error: 'Too many requests' });
      }
      
      times.push(now);
      requestCounts.set(ip, times);
      next();
    });

    app.get('/auth/discord', async (req, res) => {
    try {
        if (!this.db || !this.db.isAvailable()) {
            return res.status(503).send('Login is temporarily unavailable. Please try again later.');
        }

        const state = crypto.randomBytes(32).toString('hex');

        const saved = await this.db.set(
            `auth:state:${state}`,
            { createdAt: Date.now() },
            OAUTH_STATE_TTL
        );

        if (!saved) {
            return res.status(503).send('Could not start login. Please try again.');
        }

        const params = new URLSearchParams({
            client_id: process.env.CLIENT_ID,
            redirect_uri: 'https://aegis-production-de418a6f.up.railway.app/auth/discord/callback',
            response_type: 'code',
            scope: 'identify guilds',
            state
        });

        res.redirect(`https://discord.com/oauth2/authorize?${params.toString()}`);
    } catch (error) {
        console.error('Discord login error:', error);
        res.status(500).send('Something went wrong while starting login.');
    }
});
    app.get('/auth/discord/callback', async (req, res) => {
    try {
        const { code, state, error } = req.query;

        if (error) {
            return res.status(400).send('Discord login was cancelled.');
        }

        if (!code || !state || typeof code !== 'string' || typeof state !== 'string') {
            return res.status(400).send('Invalid login request.');
        }

        if (!this.db || !this.db.isAvailable()) {
            return res.status(503).send('Login is temporarily unavailable.');
        }

        const stateKey = `auth:state:${state}`;
        const savedState = await this.db.get(stateKey);

        if (!savedState || Date.now() - savedState.createdAt > OAUTH_STATE_TTL * 1000) {
            return res.status(400).send('Login expired. Please try again.');
        }

        await this.db.delete(stateKey);

        const tokenResponse = await axios.post(
            'https://discord.com/api/oauth2/token',
            new URLSearchParams({
                client_id: process.env.CLIENT_ID,
                client_secret: process.env.DISCORD_CLIENT_SECRET,
                grant_type: 'authorization_code',
                code,
                redirect_uri: 'https://aegis-production-de418a6f.up.railway.app/auth/discord/callback'
            }).toString(),
            {
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded'
                }
            }
        );

        const accessToken = tokenResponse.data.access_token;

        const userResponse = await axios.get(
            'https://discord.com/api/users/@me',
            {
                headers: {
                    Authorization: `Bearer ${accessToken}`
                }
            }
        );

        const sessionId = crypto.randomBytes(32).toString('hex');

        const encryptionKey = crypto.scryptSync(
            process.env.SESSION_SECRET,
            'aegis-oauth-v1',
            32
        );

        const iv = crypto.randomBytes(12);
        const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey, iv);

        const encryptedToken = Buffer.concat([
            cipher.update(accessToken, 'utf8'),
            cipher.final()
        ]);

        const encryptedData = {
            iv: iv.toString('hex'),
            tag: cipher.getAuthTag().toString('hex'),
            data: encryptedToken.toString('hex')
        };

        const saved = await this.db.set(
            `auth:session:${sessionId}`,
            {
                user: userResponse.data,
                token: encryptedData,
                createdAt: Date.now()
            },
            OAUTH_SESSION_TTL
        );

        if (!saved) {
            return res.status(500).send('Could not save your login session.');
        }

        res.cookie('aegis_session', sessionId, {
            httpOnly: true,
            secure: true,
            sameSite: 'lax',
            path: '/',
            maxAge: OAUTH_SESSION_TTL * 1000
        });

        return res.redirect('/dashboard');
    } catch (err) {
        console.error('Discord callback error:', err.response?.data || err.message);
        return res.status(500).send('Discord login failed. Please try again.');
    }
});
    
    app.post('/dashboard/reorder', express.json({ limit: '16kb' }), async (req, res) => {
      try {
        const cookies = (req.headers.cookie || '').split(';');
        const sessionCookie = cookies.find(cookie =>
          cookie.trim().startsWith('aegis_session=')
        );
        if (!sessionCookie) return res.status(401).json({ error: 'Please log in again.' });

        const sessionId = sessionCookie.split('=').slice(1).join('=').trim();
        if (!/^[a-f0-9]{64}$/i.test(sessionId)) {
          return res.status(401).json({ error: 'Invalid session.' });
        }
        if (!this.db || !this.db.isAvailable()) {
          return res.status(503).json({ error: 'Dashboard temporarily unavailable.' });
        }

        const session = await this.db.get(`auth:session:${sessionId}`);
        if (!session || !session.token || !session.user) {
          return res.status(401).json({ error: 'Please log in again.' });
        }

        const encryptionKey = crypto.scryptSync(
          process.env.SESSION_SECRET,
          'aegis-oauth-v1',
          32
        );
        const iv = Buffer.from(session.token.iv, 'hex');
        const tag = Buffer.from(session.token.tag, 'hex');
        const encryptedData = Buffer.from(session.token.data, 'hex');
        const decipher = crypto.createDecipheriv('aes-256-gcm', encryptionKey, iv);
        decipher.setAuthTag(tag);
        const accessToken = Buffer.concat([
          decipher.update(encryptedData),
          decipher.final()
        ]).toString('utf8');

        const guildResponse = await axios.get(
          'https://discord.com/api/users/@me/guilds',
          { headers: { Authorization: `Bearer ${accessToken}` } }
        );
        const manageableIds = guildResponse.data
          .filter(guild => {
            const permissions = BigInt(guild.permissions);
            return (permissions & 0x20n) === 0x20n ||
                   (permissions & 0x8n) === 0x8n;
          })
          .map(guild => guild.id);

        const requestedOrder = req.body?.order;
        if (!Array.isArray(requestedOrder) ||
            requestedOrder.length !== manageableIds.length ||
            new Set(requestedOrder).size !== manageableIds.length ||
            requestedOrder.some(id => !manageableIds.includes(id))) {
          return res.status(400).json({ error: 'Invalid server order.' });
        }

        const saved = await this.db.set(
          `dashboard:order:${session.user.id}`,
          requestedOrder,
          OAUTH_SESSION_TTL
        );
        if (!saved) return res.status(500).json({ error: 'Could not save your order.' });

        return res.json({ success: true });
      } catch (error) {
        console.error('Dashboard reorder error:', error.response?.data || error.message);
        return res.status(500).json({ error: 'Could not save your server order.' });
      }
    });

    app.get('/dashboard', async (req, res) => {
      try {
        // Read the session cookie
        const cookies = (req.headers.cookie || '').split(';');
        const sessionCookie = cookies.find(cookie =>
          cookie.trim().startsWith('aegis_session=')
        );

        if (!sessionCookie) {
          return res.redirect('/auth/discord');
        }

        const sessionId = sessionCookie.split('=').slice(1).join('=').trim();

        if (!/^[a-f0-9]{64}$/i.test(sessionId)) {
          return res.redirect('/auth/discord');
        }

        // Load the saved session
        if (!this.db || !this.db.isAvailable()) {
          return res.status(503).send('Dashboard temporarily unavailable.');
        }

        const session = await this.db.get(`auth:session:${sessionId}`);

        if (!session || !session.token || !session.user) {
          return res.redirect('/auth/discord');
        }

        // Decrypt the Discord access token
        const encryptionKey = crypto.scryptSync(
          process.env.SESSION_SECRET,
          'aegis-oauth-v1',
          32
        );

        const iv = Buffer.from(session.token.iv, 'hex');
        const tag = Buffer.from(session.token.tag, 'hex');
        const encryptedData = Buffer.from(session.token.data, 'hex');

        const decipher = crypto.createDecipheriv('aes-256-gcm', encryptionKey, iv);
        decipher.setAuthTag(tag);

        const accessToken = Buffer.concat([
          decipher.update(encryptedData),
          decipher.final()
        ]).toString('utf8');

        // Get the user's Discord servers
        const guildResponse = await axios.get(
          'https://discord.com/api/users/@me/guilds',
          {
            headers: {
              Authorization: `Bearer ${accessToken}`
            }
          }
        );

        // Keep only servers the user can manage
        const manageableGuilds = guildResponse.data.filter(guild => {
          const permissions = BigInt(guild.permissions);
          return (permissions & 0x20n) === 0x20n ||
                 (permissions & 0x8n) === 0x8n;
        });

        // Escape text before placing it in HTML
        const orderKey = `dashboard:order:${session.user.id}`;
    const savedOrder = await this.db.get(orderKey, []);
    const guildOrder = Array.isArray(savedOrder) ? savedOrder : [];
    manageableGuilds.sort((a, b) => {
      const aIndex = guildOrder.indexOf(a.id);
      const bIndex = guildOrder.indexOf(b.id);
      if (aIndex === -1 && bIndex === -1) return 0;
      if (aIndex === -1) return 1;
      if (bIndex === -1) return -1;
      return aIndex - bIndex;
    });

    const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, char => ({
          '&': '&amp;',
          '<': '&lt;',
          '>': '&gt;',
          '"': '&quot;',
          "'": '&#39;'
        })[char]);

const guildList = manageableGuilds.length
  ? `<div class="guild-grid">` + manageableGuilds.map(guild => {
      const iconExtension = guild.icon?.startsWith('a_') ? 'gif' : 'png';
      const iconUrl = guild.icon
        ? `https://cdn.discordapp.com/icons/${guild.id}/${guild.icon}.${iconExtension}?size=128`
        : null;

      const guildIndex = manageableGuilds.findIndex(item => item.id === guild.id);
      return `
        <div class="guild-card" data-guild-id="${escapeHtml(guild.id)}">
          <a class="guild" href="/dashboard/server/${encodeURIComponent(guild.id)}">
            <div class="guild-icon">
              ${iconUrl
                ? `<img src="${iconUrl}" alt="">`
                : `<span>${escapeHtml(guild.name.charAt(0).toUpperCase())}</span>`
              }
            </div>
            <span class="guild-name">${escapeHtml(guild.name)}</span>
          </a>
          <div class="drag-handle" aria-hidden="true">⠿</div>
        </div>
      `;
    }).join('') + `</div>`
  : '<p>You do not have permission to manage any servers.</p>';

        res.send(`
          <!DOCTYPE html>
          <html lang="en">
          <head>
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <title>Aegis Dashboard</title>
            <style>
              body {
                margin: 0;
                padding: 40px 20px;
                background: #080f1e;
                color: #e8f1ff;
                font-family: Arial, sans-serif;
              }
              main {
                max-width: 800px;
                margin: auto;
              }
              h1 { color: #429bff; }
              .guild-grid {
                display: grid;
                grid-template-columns: repeat(2, minmax(0, 1fr));
                gap: 18px;
              }
              .guild-card {
                min-width: 0;
                background: #111e33;
                border: 1px solid #203b60;
                border-radius: 14px;
                overflow: hidden;
              }
              .server-heading {
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 16px;
              }
              .server-heading h2 { margin: 0; }
              #reorder-toggle {
                border: 1px solid #347fd0;
                border-radius: 9px;
                padding: 10px 18px;
                background: #1765b5;
                color: #fff;
                font-weight: 700;
                cursor: pointer;
              }
              #reorder-toggle:hover { background: #247bd4; }
              #reorder-toggle[aria-pressed="true"] { background: #203b60; }
              .reorder-status { min-height: 20px; color: #8fbfff; font-size: 13px; }
              .support-link {
                margin-top: 30px;
                text-align: center;
                color: #9aacc5;
                font-size: 14px;
              }
              .support-link a {
                color: #429bff;
                font-weight: 700;
                text-decoration: none;
              }
              .support-link a:hover { text-decoration: underline; }
              .guild-card { position: relative; min-width: 0; }
              .guild-card .guild { height: calc(100% - 38px); }
              .drag-handle {
                display: none;
                color: #8fbfff;
                font-size: 25px;
                text-align: center;
                line-height: 32px;
                cursor: grab;
                user-select: none;
                touch-action: none;
              }
              .guild-grid.reordering .guild-card { cursor: grab; }
              .guild-grid.reordering .guild-card .guild { pointer-events: none; }
              .guild-grid.reordering .drag-handle { display: block; }
              .guild-grid.reordering .guild-card.dragging {
                opacity: .4;
                border-color: #429bff;
              }
              .guild-grid.reordering .guild-card.drag-over {
                outline: 2px dashed #429bff;
                outline-offset: 3px;
              }
              .guild {
                display: flex;
                flex-direction: column;
                align-items: center;
                justify-content: center;
                text-align: center;
                gap: 12px;
                background: #111e33;
                border: 1px solid #203b60;
                border-radius: 14px;
                padding: 24px;
                margin: 0;
                color: #e8f1ff;
                text-decoration: none;
                transition: border-color .2s, transform .2s, background .2s;
              }
              .guild:hover {
                border-color: #429bff;
                background: #162944;
                transform: translateY(-3px);
              }
              .guild-icon {
                width: 76px;
                height: 76px;
                border-radius: 22px;
                overflow: hidden;
                background: #203b60;
                display: flex;
                align-items: center;
                justify-content: center;
                font-size: 30px;
                font-weight: bold;
                color: #fff;
              }
              .guild-icon img {
                width: 100%;
                height: 100%;
                object-fit: cover;
              }
              .guild-name {
                font-weight: 600;
                overflow-wrap: anywhere;
              }
              @media (max-width: 520px) {
                .guild-grid { grid-template-columns: 1fr; }
              }
            </style>
          </head>
          <body>
            <main>
              <h1>Aegis Dashboard</h1>
              <p>Welcome, ${escapeHtml(session.user.username)}!</p>
              <div class="server-heading">
                <h2>Your manageable servers</h2>
                <button id="reorder-toggle" type="button" aria-pressed="false">Reorder</button>
              </div>
              <p id="reorder-status" class="reorder-status" aria-live="polite"></p>
              ${guildList}
              <p class="support-link">Join the <a href="https://discord.gg/YtBu5m59zT" target="_blank" rel="noopener noreferrer">support server</a>.</p>
            </main>
            <script>
              (() => {
                const grid = document.querySelector('.guild-grid');
                const toggle = document.getElementById('reorder-toggle');
                const status = document.getElementById('reorder-status');
                if (!grid || !toggle) return;

                let reorderMode = false;
                let draggedCard = null;

                const cards = () => Array.from(grid.querySelectorAll('.guild-card'));

                toggle.addEventListener('click', () => {
                  reorderMode = !reorderMode;
                  grid.classList.toggle('reordering', reorderMode);
                  toggle.setAttribute('aria-pressed', String(reorderMode));
                  toggle.textContent = reorderMode ? 'Done' : 'Reorder';
                  status.textContent = reorderMode
                    ? 'Drag a server card to move it. Select Done when finished.'
                    : 'Your server order is saved.';
                  cards().forEach(card => {
                    card.draggable = reorderMode;
                  });
                });

                grid.addEventListener('dragstart', event => {
                  if (!reorderMode) {
                    event.preventDefault();
                    return;
                  }
                  draggedCard = event.target.closest('.guild-card');
                  if (!draggedCard) return;
                  draggedCard.classList.add('dragging');
                  event.dataTransfer.effectAllowed = 'move';
                  event.dataTransfer.setData('text/plain', draggedCard.dataset.guildId);
                });

                grid.addEventListener('dragover', event => {
                  if (!reorderMode || !draggedCard) return;
                  event.preventDefault();
                  const target = event.target.closest('.guild-card');
                  if (!target || target === draggedCard) return;
                  const rect = target.getBoundingClientRect();
                  const insertAfter = event.clientY > rect.top + rect.height / 2;
                  grid.insertBefore(draggedCard, insertAfter ? target.nextSibling : target);
                  cards().forEach(card => card.classList.toggle('drag-over', card === target));
                });

                grid.addEventListener('drop', event => {
                  if (!reorderMode) return;
                  event.preventDefault();
                  cards().forEach(card => card.classList.remove('drag-over'));
                });

                grid.addEventListener('dragend', async () => {
                  if (!draggedCard) return;
                  draggedCard.classList.remove('dragging');
                  cards().forEach(card => card.classList.remove('drag-over'));
                  draggedCard = null;
                  status.textContent = 'Saving order…';

                  try {
                    const response = await fetch('/dashboard/reorder', {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({
                        order: cards().map(card => card.dataset.guildId)
                      })
                    });
                    const result = await response.json();
                    if (!response.ok || !result.success) {
                      throw new Error(result.error || 'Could not save your order.');
                    }
                    status.textContent = 'Order saved!';
                  } catch (error) {
                    status.textContent = error.message + ' Refresh the page to restore the saved order.';
                  }
                });
              })();
            </script>
          </body>
          </html>
        `);
      } catch (error) {
        console.error('Dashboard error:', error.response?.data || error.message);
        return res.status(500).send('Could not load your dashboard. Please try logging in again.');
      }
    });

    
    app.get('/dashboard/server/:guildId', async (req, res) => {
      try {
        const cookies = (req.headers.cookie || '').split(';');
        const sessionCookie = cookies.find(cookie =>
          cookie.trim().startsWith('aegis_session=')
        );

        if (!sessionCookie) {
          return res.redirect('/auth/discord');
        }

        const sessionId = sessionCookie.split('=').slice(1).join('=').trim();

        if (!/^[a-f0-9]{64}$/i.test(sessionId)) {
          return res.redirect('/auth/discord');
        }

        const guildId = req.params.guildId;

        if (!/^\d{17,20}$/.test(guildId)) {
          return res.status(400).send('Invalid server ID.');
        }

        if (!this.db || !this.db.isAvailable()) {
          return res.status(503).send('Dashboard temporarily unavailable.');
        }

        const session = await this.db.get(`auth:session:${sessionId}`);

        if (!session || !session.token || !session.user) {
          return res.redirect('/auth/discord');
        }

        const encryptionKey = crypto.scryptSync(
          process.env.SESSION_SECRET,
          'aegis-oauth-v1',
          32
        );

        const iv = Buffer.from(session.token.iv, 'hex');
        const tag = Buffer.from(session.token.tag, 'hex');
        const encryptedData = Buffer.from(session.token.data, 'hex');

        const decipher = crypto.createDecipheriv('aes-256-gcm', encryptionKey, iv);
        decipher.setAuthTag(tag);

        const accessToken = Buffer.concat([
          decipher.update(encryptedData),
          decipher.final()
        ]).toString('utf8');

        const guildResponse = await axios.get(
          'https://discord.com/api/users/@me/guilds',
          {
            headers: {
              Authorization: `Bearer ${accessToken}`
            }
          }
        );

        const selectedGuild = guildResponse.data.find(guild => {
          if (guild.id !== guildId) return false;

          const permissions = BigInt(guild.permissions);

          return (permissions & 0x20n) === 0x20n ||
                 (permissions & 0x8n) === 0x8n;
        });

        if (!selectedGuild) {
          return res.status(403).send('You cannot manage this server.');
        }

        const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, char => ({
          '&': '&amp;',
          '<': '&lt;',
          '>': '&gt;',
          '"': '&quot;',
          "'": '&#39;'
        })[char]);

        res.send(`
          <!DOCTYPE html>
          <html lang="en">
          <head>
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <title>Aegis - ${escapeHtml(selectedGuild.name)}</title>
            <style>
              body {
                margin: 0;
                padding: 40px 20px;
                background: #080f1e;
                color: #e8f1ff;
                font-family: Arial, sans-serif;
              }
              main {
                max-width: 800px;
                margin: auto;
              }
              h1 { color: #429bff; }
              a { color: #429bff; }
              .panel {
                background: #111e33;
                border: 1px solid #203b60;
                border-radius: 10px;
                padding: 22px;
                margin-top: 20px;
              }
            </style>
          </head>
          <body>
            <main>
              <h1>${escapeHtml(selectedGuild.name)}</h1>
              <p>Welcome to this server's Aegis settings.</p>
              <div class="panel">
                <h2>Server dashboard</h2>
                <p>Server ID: ${escapeHtml(selectedGuild.id)}</p>
                <p>Configuration options will appear here as we build them.</p>
              </div>
              <p><a href="/dashboard">← Back to all servers</a></p>
            </main>
          </body>
          </html>
        `);
      } catch (error) {
        console.error('Server dashboard error:', error.response?.data || error.message);
        return res.status(500).send('Could not load this server dashboard.');
      }
    });

    app.get('/health', (req, res) => {
      const dbStatus = this.db?.getStatus?.() || { isDegraded: 'unknown' };
      const status = {
        status: 'healthy',
        timestamp: new Date().toISOString(),
        uptime: process.uptime(),
        database: {
          connected: dbStatus.connectionType !== 'none',
          degraded: dbStatus.isDegraded,
          type: dbStatus.connectionType
        }
      };
      res.status(200).json(status);
    });

    app.get('/ready', (req, res) => {
      const dbStatus = this.db?.getStatus?.() || { isDegraded: true, connectionType: 'none' };
      const isReady = this.isReady() && !dbStatus.isDegraded;

      const metrics = {
        guildCount: this.guilds?.cache?.size ?? 0,
        commandCount: this.commands?.size ?? 0,
        database: {
          mode: dbStatus.connectionType,
          degraded: dbStatus.isDegraded,
          degradedReason: dbStatus.degradedReason ?? null,
        },
        schemaVersion: EXPECTED_SCHEMA_VERSION,
        schemaLabel: EXPECTED_SCHEMA_LABEL,
      };

      if (isReady) {
        return res.status(200).json({
          ready: true,
          message: 'Bot is ready',
          metrics,
        });
      }

      res.status(503).json({
        ready: false,
        reason: !this.isReady() ? 'Bot not Ready' : 'Database degraded',
        metrics,
      });
    });

    app.get('/', (req, res) => {
      res.status(200).json({ 
        message: 'TitanBot System Online',
        version: pkg.version,
        timestamp: new Date().toISOString()
      });
    });

    const startServer = (port, attempt = 0) => {
      let hasStartedListening = false;
      const server = app.listen(port, host, () => {
        hasStartedListening = true;
        this.webServer = server;
        startupLog(`✅ Web Server running on ${host}:${port}`);
        startupLog(`Health endpoint: http://${host}:${port}/health`);
        startupLog(`Ready endpoint: http://${host}:${port}/ready`);
      });

      server.on('error', (error) => {
        const errorCode = error?.code || 'UNKNOWN_ERROR';
        const errorMessage = error?.message || 'Unknown server error';

        if (!hasStartedListening && errorCode === 'EADDRINUSE' && attempt < maxPortRetryAttempts) {
          const nextPort = port + 1;
          startupLog(`Port ${port} is already in use. Trying port ${nextPort}...`);
          setTimeout(() => startServer(nextPort, attempt + 1), 250);
          return;
        }

        if (hasStartedListening && errorCode === 'EADDRINUSE') {
          logger.warn(`Web server reported a duplicate bind warning on ${host}:${port}, but the bot remains online.`);
          return;
        }

        logger.error(`❌ Web server error on port ${port} (${errorCode}): ${errorMessage}`);

        if (!hasStartedListening) {
          process.exit(1);
        }
      });
    };

    startServer(configuredPort, 0);
  }

  setupCronJobs() {
    cron.schedule('0 6 * * *', runSafeTask('birthday_check', () => checkBirthdays(this)));
    cron.schedule('* * * * *', runSafeTask('giveaway_check', () => checkGiveaways(this)));
    cron.schedule('*/15 * * * *', runSafeTask('counter_update', () => this.updateAllCounters()));
  }

  async updateAllCounters() {
    if (!this.db) {
      logger.warn('Database not available for counter updates');
      return;
    }
    
    for (const [guildId, guild] of this.guilds.cache) {
      try {
        const counters = await getServerCounters(this, guildId);
        const validCounters = [];
        const orphanedCounters = [];
        
        for (const counter of counters) {
          if (counter && counter.type && counter.channelId && counter.enabled !== false) {
            const channel = guild.channels.cache.get(counter.channelId);
            if (channel) {
              validCounters.push(counter);
              await updateCounter(this, guild, counter);
            } else {
              orphanedCounters.push(counter);
              logger.info(`Removing orphaned counter ${counter.id} (type: ${counter.type}, deleted channel: ${counter.channelId}) from guild ${guildId}`);
            }
          }
        }
        
        // Save cleaned counters if any were orphaned
        // Save cleaned counters if any were orphaned
        if (orphanedCounters.length > 0) {
          await saveServerCounters(this, guildId, validCounters);
          logger.info(`Cleaned up ${orphanedCounters.length} orphaned counter(s) from guild ${guildId} during scheduled update`);
        }
      } catch (error) {
        logger.error(`Error updating counters for guild ${guildId}:`, error);
      }
    }
  }

  async loadHandlers() {
    startupLog('Loading handlers...');
    const handlers = [
      { path: 'events', type: 'default', required: true },
      { path: 'interactions', type: 'default', required: true }
    ];

    for (const handler of handlers) {
      try {
        startupLog(`Loading handler: ${handler.path}`);
        const module = await import(`./handlers/loaders/${handler.path}.js`);
        const loaderFn = handler.type.startsWith('named:')
          ? module[handler.type.split(':')[1]]
          : module.default;

        if (typeof loaderFn === 'function') {
          await loaderFn(this);
          startupLog(`✅ Loaded ${handler.path}`);
        } else {
          throw new Error(`Invalid loader export from ${handler.path}`);
        }
      } catch (error) {
        if (handler.required) {
          logger.error(`❌ Failed to load required handler ${handler.path}:`, error.message);
          throw error;
        } else if (error.code !== 'MODULE_NOT_FOUND') {
          logger.warn(`⚠️  Failed to load optional handler ${handler.path}:`, error.message);
        }
      }
    }
  }

  async registerCommands() {
    try {
      await registerSlashCommands(this, { clientId: this.config.bot.clientId });
    } catch (error) {
      logger.error('Error registering commands:', error);
    }
  }

  async shutdown(reason = 'UNKNOWN') {
    shutdownLog(`Bot is shutting down (${reason})...`);
    logger.info(`\n${'='.repeat(60)}`);
    logger.info(`🛑 Graceful Shutdown Initiated (${reason})`);
    logger.info(`${'='.repeat(60)}`);

    try {
      
      logger.info('Stopping cron jobs...');
      cron.getTasks().forEach(task => task.stop());
      logger.info('✅ Cron jobs stopped');

      logger.info('Stopping music players...');
      await shutdownMusic(this);
      logger.info('✅ Music players stopped');

      if (this.webServer) {
        logger.info('Closing web server...');
        await new Promise((resolve) => this.webServer.close(resolve));
        logger.info('✅ Web server closed');
      }

      // Close database connection
      // Close database connection
      if (this.db && this.db.db) {
        logger.info('Closing database connection...');
        try {
          if (this.db.db.pool) {
            await this.db.db.pool.end();
            logger.info('✅ Database connection closed');
          }
        } catch (error) {
          logger.warn('Error closing database pool:', error.message);
        }
      }

      logger.info('Destroying Discord client...');
      if (this.isReady()) {
        try {
          this.destroy();
          logger.info('✅ Discord client destroyed');
        } catch (error) {

          logger.warn('Discord client destroy warning (non-critical):', error.message);
        }
      }

      logger.info('✅ Graceful shutdown complete');
  shutdownLog('Bot stopped successfully.');
      process.exit(0);
    } catch (error) {
      logger.error('Error during graceful shutdown:', error);
      process.exit(1);
    }
  }
}

try {
  const bot = new TitanBot();
  
  const setupShutdown = () => {
    process.on('SIGTERM', () => bot.shutdown('SIGTERM'));
    process.on('SIGINT', () => bot.shutdown('SIGINT'));
    
    process.on('uncaughtException', (error) => {
      // Process state may be corrupt after an uncaught throw; log and shut down cleanly.
      handleTaskError('uncaught_exception', error, { fatal: true });
      bot.shutdown('UNCAUGHT_EXCEPTION');
    });

    process.on('unhandledRejection', (reason) => {
      const code = reason?.code;
      if (code === 10062 || code === 40060 || code === 50027) {
        logger.warn('Recoverable Discord interaction rejection:', reason?.message || reason);
        return;
      }
      if (reason?.message?.includes('Queue is empty')) {
        return;
      }

      // A stray rejection is a bug to fix, not a reason to take the bot down.
      // Log loudly with full context; the central task handler categorizes it.
      handleTaskError('unhandled_rejection', reason instanceof Error ? reason : new Error(String(reason)), {
        errorCode: ErrorCodes.UNHANDLED_REJECTION,
      });
    });
  };
  
  setupShutdown();
  bot.start().catch((error) => {
    logger.error('Fatal error during bot startup:', error);
    bot.shutdown('STARTUP_ERROR');
  });
} catch (error) {
  logger.error('Fatal error during bot startup:', error);
  process.exit(1);
}

export default TitanBot;
