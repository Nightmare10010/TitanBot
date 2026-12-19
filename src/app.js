import axios from 'axios';
import crypto from 'node:crypto';
import 'dotenv/config';
import { Client, Collection, GatewayIntentBits, ActionRowBuilder, StringSelectMenuBuilder, EmbedBuilder, PermissionFlagsBits, ChannelType } from 'discord.js';
import { REST } from '@discordjs/rest';
import express from 'express';
import cron from 'node-cron';

import config from './config/application.js';
import { initializeDatabase, getWelcomeConfig, saveWelcomeConfig } from './utils/database.js';
import { getGuildConfig } from './services/config/guildConfig.js';
import { getServerCounters, saveServerCounters, updateCounter } from './services/serverstatsService.js';
import { logger, startupLog, shutdownLog } from './utils/logger.js';
import { checkBirthdays } from './services/birthdayService.js';
import { checkGiveaways } from './services/giveawayService.js';
import { loadCommands, registerCommands as registerSlashCommands } from './handlers/loaders/commandLoader.js';
import { runSafeTask, handleTaskError, ErrorCodes } from './utils/errorHandler.js';
import { initializeMusic } from './services/music/riffySetup.js';
import { shutdownMusic } from './services/music/playerHandler.js';
import { EXPECTED_SCHEMA_VERSION, EXPECTED_SCHEMA_LABEL } from './config/database/schemaVersion.js';
import { createReactionRoleMessage, getAllReactionRoleMessages } from './services/reactionRoleService.js';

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
            const canManage = (permissions & 0x20n) === 0x20n ||
                              (permissions & 0x8n) === 0x8n;
            return canManage && this.guilds.cache.has(guild.id);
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
          const canManage = (permissions & 0x20n) === 0x20n ||
                            (permissions & 0x8n) === 0x8n;
          return canManage && this.guilds.cache.has(guild.id);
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

const addBotUrl = 'https://discord.com/oauth2/authorize?client_id=1573740072325353532';
const guildList = `<div class="guild-grid">` + manageableGuilds.map(guild => {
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
    }).join('') + `
      <a class="guild add-bot-card" href="${addBotUrl}" target="_blank" rel="noopener noreferrer">
        <div class="guild-icon add-bot-icon">＋</div>
        <span class="guild-name">Add bot</span>
      </a>
    </div>`;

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
              .add-bot-card { min-height: 176px; }
              .add-bot-icon { color: #69b5ff; font-size: 48px; border: 1px dashed #347fd0; }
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
                <h2>Your servers with Aegis</h2>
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

    

    app.post('/dashboard/server/:guildId/profile', express.json({ limit: '12mb' }), async (req, res) => {
      try {
        const cookie=(req.headers.cookie||'').split(';').find(x=>x.trim().startsWith('aegis_session='));
        if(!cookie)return res.status(401).json({error:'Please log in again.'});
        const sid=cookie.split('=').slice(1).join('=').trim(), gid=req.params.guildId;
        if(!/^[a-f0-9]{64}$/i.test(sid)||!/^\d{17,20}$/.test(gid))return res.status(400).json({error:'Invalid request.'});
        if(!this.db||!this.db.isAvailable())return res.status(503).json({error:'Dashboard unavailable.'});
        const session=await this.db.get(`auth:session:${sid}`);
        if(!session?.token||!session?.user)return res.status(401).json({error:'Please log in again.'});
        const key=crypto.scryptSync(process.env.SESSION_SECRET,'aegis-oauth-v1',32);
        const decipher=crypto.createDecipheriv('aes-256-gcm',key,Buffer.from(session.token.iv,'hex'));
        decipher.setAuthTag(Buffer.from(session.token.tag,'hex'));
        const userToken=Buffer.concat([decipher.update(Buffer.from(session.token.data,'hex')),decipher.final()]).toString('utf8');
        const guilds=await axios.get('https://discord.com/api/users/@me/guilds',{headers:{Authorization:`Bearer ${userToken}`}});
        const owned=guilds.data.some(g=>g.id===gid&&g.owner===true);
        const guild=this.guilds.cache.get(gid);
        if(!owned||!guild)return res.status(403).json({error:'Only this server owner can edit Aegis profile settings.'});
        const body=req.body||{}, update={};
        if(typeof body.nickname==='string'){
          const nickname=body.nickname.trim();
          if(nickname.length>32)return res.status(400).json({error:'The server-specific bot name must be 32 characters or fewer.'});
          update.nick=nickname||null;
        }
        for(const field of ['avatar','banner']){
          if(body[field]!==undefined){
            const value=body[field];
            if(value===null||value===''){update[field]=null;continue;}
            if(typeof value!=='string'||value.length>10_500_000||!/^data:image\/(png|jpe?g|gif|webp);base64,[A-Za-z0-9+/]+=*$/.test(value))return res.status(400).json({error:`Choose a valid PNG, JPG, GIF, or WebP ${field} image under 7 MB.`});
            update[field]=value;
          }
        }
        if(!Object.keys(update).length)return res.status(400).json({error:'No profile changes were provided.'});
        await axios.patch(`https://discord.com/api/v10/guilds/${gid}/members/@me`,update,{headers:{Authorization:`Bot ${config.bot.token}`,'Content-Type':'application/json'}});
        return res.json({success:true});
      }catch(error){
        console.error('Aegis guild profile update error:',error.response?.data||error.message);
        const discordMessage=error.response?.data?.message;
        return res.status(500).json({error:discordMessage||'Discord could not update the bot profile. This server may not support one of the selected profile images.'});
      }
    });

    app.post('/dashboard/server/:guildId/settings', express.json({ limit: '32kb' }), async (req, res) => {
      try {
        const cookie=(req.headers.cookie||'').split(';').find(x=>x.trim().startsWith('aegis_session='));
        if(!cookie)return res.status(401).json({error:'Please log in again.'});
        const sid=cookie.split('=').slice(1).join('=').trim(), gid=req.params.guildId;
        if(!/^[a-f0-9]{64}$/i.test(sid)||!/^\d{17,20}$/.test(gid))return res.status(400).json({error:'Invalid request.'});
        if(!this.db||!this.db.isAvailable())return res.status(503).json({error:'Dashboard unavailable.'});
        const session=await this.db.get(`auth:session:${sid}`);
        if(!session?.token||!session?.user)return res.status(401).json({error:'Please log in again.'});
        const key=crypto.scryptSync(process.env.SESSION_SECRET,'aegis-oauth-v1',32);
        const d=crypto.createDecipheriv('aes-256-gcm',key,Buffer.from(session.token.iv,'hex'));
        d.setAuthTag(Buffer.from(session.token.tag,'hex'));
        const token=Buffer.concat([d.update(Buffer.from(session.token.data,'hex')),d.final()]).toString('utf8');
        const list=await axios.get('https://discord.com/api/users/@me/guilds',{headers:{Authorization:`Bearer ${token}`}});
        const permitted=list.data.some(g=>{if(g.id!==gid)return false;const p=BigInt(g.permissions);return (p&0x20n)===0x20n||(p&0x8n)===0x8n;});
        if(!permitted)return res.status(403).json({error:'You cannot manage this server.'});
        const b=req.body||{}, str=(v,n=1000)=>typeof v==='string'?v.trim().slice(0,n):'';
        if(b.section==='commands'){
          const cfg=await getGuildConfig(this,gid);
          const mode=['slash','prefix','both'].includes(b.commandMode)?b.commandMode:'both';
          const prefix=str(b.prefix,5);
          if(!prefix||/\\s/.test(prefix))return res.status(400).json({error:'Choose a prefix without spaces (1–5 characters).'});
          cfg.commandMode=mode;cfg.prefix=prefix;
          const {setGuildConfig}=await import('./services/config/guildConfig.js');await setGuildConfig(this,gid,cfg);
        }else if(b.section==='leveling'){
          const cfg=await getGuildConfig(this,gid), old=cfg.leveling||{}, min=Math.max(1,Math.min(1000,Number(b.minXp)||15)),max=Math.max(min,Math.min(1000,Number(b.maxXp)||25));
          cfg.leveling={...old,enabled:b.enabled===true,xpRange:{min,max},xpPerMessage:{min,max},xpCooldown:Math.max(0,Math.min(3600,Number(b.cooldown)||0)),announceLevelUp:b.announce===true,levelUpMessage:str(b.levelUpMessage)||'{user} has leveled up to level {level}!',levelUpChannel:str(b.levelUpChannel,30)||null};
          const {setGuildConfig}=await import('./services/config/guildConfig.js');await setGuildConfig(this,gid,cfg);
        }else if(b.section==='greetings'){
          const old=await getWelcomeConfig(this,gid),ok=await saveWelcomeConfig(this,gid,{...old,enabled:b.welcomeEnabled===true,channelId:str(b.welcomeChannel,30)||null,welcomeMessage:str(b.welcomeMessage)||'Welcome {user} to {server}!',welcomePing:b.welcomePing===true,goodbyeEnabled:b.goodbyeEnabled===true,goodbyeChannelId:str(b.goodbyeChannel,30)||null,leaveMessage:str(b.goodbyeMessage)||'{user} has left the server.',goodbyePing:b.goodbyePing===true});
          if(!ok)return res.status(500).json({error:'Could not save greetings.'});
        }else if(b.section==='roles'){
          const old=await getWelcomeConfig(this,gid);
          const selected=Array.isArray(b.roleIds)?[...new Set(b.roleIds.map(x=>str(x,30)).filter(x=>/^\d{17,20}$/.test(x)))].slice(0,10):[];
          const guild=this.guilds.cache.get(gid), botTop=guild?.members?.me?.roles?.highest?.position??-1;
          for(const roleId of selected){const role=guild?.roles?.cache?.get(roleId);if(!role||role.managed||role.position>=botTop||role.permissions.has('Administrator')||role.permissions.has('ManageRoles')||role.permissions.has('ManageGuild'))return res.status(400).json({error:'A selected role is unavailable or too powerful for autorole.'});}
          const ok=await saveWelcomeConfig(this,gid,{...old,roleIds:b.enabled===true?selected:[],autoRoleDelay:Math.max(0,Math.min(300,Number(b.delay)||0))});
          if(!ok)return res.status(500).json({error:'Could not save autorole.'});
        }else if(b.section==='moderation'){
          const cfg=await getGuildConfig(this,gid);
          cfg.autoModeration={enabled:b.enabled===true,scamNuker:b.scamNuker===true,hardKeywords:b.hardKeywords===true,spamPing:b.spamPing===true,spamText:b.spamText===true};
          cfg.logChannelId=str(b.logChannel,30)||null;
          const {setGuildConfig}=await import('./services/config/guildConfig.js');await setGuildConfig(this,gid,cfg);
        }else return res.status(400).json({error:'Unknown settings section.'});
        return res.json({success:true});
      }catch(error){console.error('Aegis settings save error:',error);const message=typeof error?.userMessage==='string'?error.userMessage:(typeof error?.message==='string'?error.message:'Unexpected server error.');return res.status(500).json({error:message.slice(0,240)});}
    });

    app.post('/dashboard/server/:guildId/reaction-roles', express.json({limit:'16kb'}), async (req,res)=>{
      let postedMessage=null;
      try{
        const cookie=(req.headers.cookie||'').split(';').find(x=>x.trim().startsWith('aegis_session='));
        if(!cookie)return res.status(401).json({error:'Please log in again.'});
        const sid=cookie.split('=').slice(1).join('=').trim(),gid=req.params.guildId;
        if(!/^[a-f0-9]{64}$/i.test(sid)||!/^\d{17,20}$/.test(gid))return res.status(400).json({error:'Invalid request.'});
        if(!this.db||!this.db.isAvailable())return res.status(503).json({error:'Dashboard unavailable.'});
        const session=await this.db.get(`auth:session:${sid}`);
        if(!session?.token||!session?.user)return res.status(401).json({error:'Please log in again.'});
        const key=crypto.scryptSync(process.env.SESSION_SECRET,'aegis-oauth-v1',32);
        const decipher=crypto.createDecipheriv('aes-256-gcm',key,Buffer.from(session.token.iv,'hex'));
        decipher.setAuthTag(Buffer.from(session.token.tag,'hex'));
        const token=Buffer.concat([decipher.update(Buffer.from(session.token.data,'hex')),decipher.final()]).toString('utf8');
        const list=await axios.get('https://discord.com/api/users/@me/guilds',{headers:{Authorization:`Bearer ${token}`}});
        const allowed=list.data.some(g=>{if(g.id!==gid)return false;const p=BigInt(g.permissions);return (p&0x20n)===0x20n||(p&0x8n)===0x8n;});
        if(!allowed)return res.status(403).json({error:'You cannot manage this server.'});
        const guild=this.guilds.cache.get(gid),bot=guild?.members?.me;
        if(!guild||!bot)return res.status(404).json({error:'Aegis is not available in this server.'});
        if(!bot.permissions.has(PermissionFlagsBits.ManageRoles)||!bot.permissions.has(PermissionFlagsBits.SendMessages))return res.status(403).json({error:'Aegis needs Manage Roles and Send Messages permissions.'});
        const b=req.body||{},channel=guild.channels.cache.get(String(b.channelId||'')),title=String(b.title||'').trim().slice(0,256),description=String(b.description||'').trim().slice(0,4000);
        const ids=Array.isArray(b.roleIds)?[...new Set(b.roleIds.map(String))]:[];
        if(!channel||![ChannelType.GuildText,ChannelType.GuildAnnouncement].includes(channel.type))return res.status(400).json({error:'Choose a valid text channel.'});
        if(!title||!description)return res.status(400).json({error:'Add a title and description.'});
        if(ids.length<1||ids.length>5)return res.status(400).json({error:'Choose between 1 and 5 roles.'});
        if(!channel.permissionsFor(bot)?.has(PermissionFlagsBits.SendMessages))return res.status(403).json({error:'Aegis cannot send messages in that channel.'});
        if((await getAllReactionRoleMessages(this,gid)).length>=5)return res.status(400).json({error:'This server already has the maximum of 5 panels.'});
        const selected=[];
        for(const id of ids){const role=guild.roles.cache.get(id);if(!role||role.id===gid||role.managed||role.position>=bot.roles.highest.position||role.permissions.has(PermissionFlagsBits.Administrator)||role.permissions.has(PermissionFlagsBits.ManageGuild)||role.permissions.has(PermissionFlagsBits.ManageRoles))return res.status(400).json({error:'One selected role is unavailable or too powerful for Aegis to assign.'});selected.push(role);}
        const row=new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId('reaction_roles').setPlaceholder('Select your roles').setMinValues(0).setMaxValues(selected.length).addOptions(selected.map(role=>({label:role.name.slice(0,100),description:(`Add or remove ${role.name}`).slice(0,100),value:role.id,emoji:'🎭'}))));
        const embed=new EmbedBuilder().setTitle(title).setDescription(description).setColor(0x2589ee).addFields({name:'Available Roles',value:selected.map(role=>`• ${role}`).join('\n')}).setFooter({text:'Select roles from the dropdown menu below'});
        postedMessage=await channel.send({embeds:[embed],components:[row]});
        await createReactionRoleMessage(this,gid,channel.id,postedMessage.id,selected.map(role=>role.id));
        return res.json({success:true,url:postedMessage.url});
      }catch(error){console.error('Reaction role dashboard setup error:',error.message);if(postedMessage)await postedMessage.delete().catch(()=>{});return res.status(500).json({error:'Could not create the reaction-role panel. Check Aegis permissions and try again.'});}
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
          if (guild.id !== guildId || !this.guilds.cache.has(guildId)) return false;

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


        const guildConfig = await getGuildConfig(this, guildId);
        const welcomeConfig = await getWelcomeConfig(this, guildId);
        const level = guildConfig.leveling || { enabled:true, xpRange:{min:15,max:25}, xpCooldown:20, announceLevelUp:true, levelUpMessage:'{user} has leveled up to level {level}!', levelUpChannel:null };
        const botGuild = this.guilds.cache.get(guildId);
        const isServerOwner = String(botGuild?.ownerId||'') === String(session.user.id);
        const botMember = botGuild?.members?.me;
        const memberCount = botGuild?.memberCount ?? 0;
        const channels = botGuild ? botGuild.channels.cache.filter(x=>x.isTextBased()).map(x=>({id:x.id,name:x.name})) : [];
        const roles = botGuild ? botGuild.roles.cache.filter(x=>x.id!==guildId&&!x.managed).map(x=>({id:x.id,name:x.name,color:x.hexColor||'#64748b',emoji:x.unicodeEmoji||'',iconUrl:x.iconURL?.({size:32})||''})) : [];
        const opts = (items, selected, empty) => '<option value="">'+empty+'</option>'+items.map(x=>'<option value="'+escapeHtml(x.id)+'" '+(x.id===selected?'selected':'')+'>'+escapeHtml(x.name)+'</option>').join('');

        res.send(`
          <!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
          <title>Aegis — ${escapeHtml(selectedGuild.name)}</title><style>
          *{box-sizing:border-box}body{margin:0;padding:34px 22px;background:radial-gradient(ellipse at 12% 0%,#12345b 0%,#080f1e 42%);color:#e8f1ff;font-family:Inter,Arial,sans-serif}main{max-width:1240px;margin:auto}
          h1{color:#f2f7ff;font-size:32px;letter-spacing:-.7px;margin:16px 0 6px}a{color:#69b5ff;text-decoration:none}.layout{display:grid;grid-template-columns:245px minmax(0,1fr);gap:22px;margin-top:28px;align-items:start}
          nav,.panel{background:rgba(13,27,48,.94);border:1px solid #24466f;border-radius:18px;padding:20px;box-shadow:0 18px 55px rgba(0,0,0,.22)}nav{position:sticky;top:18px}.nav{display:block;width:100%;padding:14px 15px;margin:5px 0;border:1px solid transparent;border-radius:11px;background:transparent;color:#a9bdd8;text-align:left;font-weight:700;cursor:pointer;transition:.18s}.nav.active,.nav:hover{background:linear-gradient(110deg,#123d69,#102b4b);border-color:#2866a5;color:white}
          .section{display:none}.section.active{display:block}.muted{color:#9aacc5;font-size:14px;line-height:1.5}.field{margin:17px 0}.field label{display:block;margin-bottom:8px;font-weight:bold;font-size:14px}
          input[type=text],input[type=number],select,textarea{width:100%;padding:11px;border-radius:8px;border:1px solid #29496f;background:#091629;color:#e8f1ff}textarea{min-height:85px;resize:vertical}
          .role-picker-heading{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:10px}.role-picker-heading label{margin:0}.role-count{font-size:12px;font-weight:800;color:#8fc8ff;background:#102b49;border:1px solid #285b8b;border-radius:999px;padding:6px 10px}.role-picker{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;max-height:290px;overflow:auto;padding:5px;border:1px solid #203d60;border-radius:13px;background:#081426}.role-option{display:flex;align-items:center;gap:10px;min-width:0;padding:10px 11px;border:1px solid #1d3552;border-radius:10px;background:#0d1d32;cursor:pointer;transition:border-color .15s,background .15s}.role-option:hover{border-color:#347fc0;background:#102744}.role-option:has(input:checked){border-color:#2788e8;background:#12345a;box-shadow:inset 0 0 0 1px #2788e8}.role-option input{position:absolute;opacity:0;pointer-events:none}.role-swatch{width:4px;height:25px;flex:0 0 4px;border-radius:8px;background:var(--role-color)}.role-icon{width:23px;height:23px;object-fit:cover;border-radius:6px;flex:0 0 23px}.role-emoji{width:23px;flex:0 0 23px;text-align:center;font-size:19px;line-height:23px}.role-emoji-empty{font-size:13px;color:#7186a2}.role-option-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px;font-weight:800;color:var(--role-color)}.role-checkmark{margin-left:auto;color:#70bdff;font-weight:900;opacity:0}.role-option:has(input:checked) .role-checkmark{opacity:1}
           .rr-example-wrap{margin-top:22px;padding:16px;border:1px solid #24466c;border-radius:14px;background:linear-gradient(145deg,#0b1a2d,#0d223b)}
           .rr-example-heading{display:flex;justify-content:space-between;align-items:center;gap:10px;margin-bottom:14px;font-size:13px;font-weight:800;color:#c6e3ff}
           .rr-example-heading span{font-size:10px;letter-spacing:1px;color:#70bdff;background:#12345a;border:1px solid #285b8b;border-radius:20px;padding:4px 8px}
           .rr-example-discord{display:flex;gap:11px;align-items:flex-start;min-height:150px}
           .rr-example-avatar{width:34px;height:34px;flex:0 0 34px;border-radius:50%;display:grid;place-items:center;background:#1766b3;color:white;font-weight:900}
           .rr-example-content{flex:1;min-width:0}
           .rr-example-author{font-size:12px;font-weight:800;color:#f1f5f9;margin:1px 0 8px}
           .rr-example-author small{font-size:9px;background:#1766b3;border-radius:3px;padding:2px 4px;margin-left:4px}
           .rr-example-author time{font-weight:400;color:#7f91a8;margin-left:5px}
           .rr-example-embed{border-left:3px solid #2788e8;border-radius:4px;background:#101b2b;padding:13px 14px;max-width:520px;min-height:112px;transition:opacity .65s ease,transform .65s ease}
           .rr-example-embed.rr-fading{opacity:0;transform:translateY(-7px)}
           .rr-example-title{font-size:16px;font-weight:800;color:#f3f7ff;min-height:22px;white-space:pre-wrap;overflow-wrap:anywhere}
           .rr-example-description{font-size:13px;line-height:1.55;color:#c7d2e0;margin-top:8px;min-height:40px;white-space:pre-wrap;overflow-wrap:anywhere}
           .rr-example-options{display:none;margin-top:7px;padding:7px;background:#0b1728;border:1px solid #29496f;border-radius:9px}.rr-example-options.rr-open{display:block;animation:rr-pop .2s ease-out}.rr-example-option{display:flex;align-items:center;gap:9px;padding:9px 10px;border-radius:7px;color:#dceaff;font-size:13px;background:#142944}.rr-example-option b{margin-left:auto;color:#55b7ff;opacity:0;transform:scale(.6);transition:.2s}.rr-example-option.rr-picked b{opacity:1;transform:scale(1)}@keyframes rr-pop{from{opacity:0;transform:translateY(-5px)}to{opacity:1;transform:translateY(0)}}.rr-example-select{margin-top:12px;border:1px solid #34445b;border-radius:5px;padding:9px 11px;font-size:12px;color:#b8c5d6;background:#182538}
           @media(max-width:680px){.role-picker{grid-template-columns:1fr}}\n          /* Keep every category in the same full-width layout: tabs first, settings below. */\n          .layout{grid-template-columns:minmax(0,1fr)}\n          .layout nav{position:static;display:flex;flex-wrap:wrap;gap:6px;min-width:0}\n          .layout .nav{width:auto;flex:1 1 145px;margin:0}\n          .layout .panel{grid-column:1;min-width:0;width:100%}\n          .layout .section,.layout .section form{width:100%;min-width:0}\n          .layout .field,.layout .check{max-width:100%}\n          .general-heading{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;margin-bottom:22px}.general-eyebrow{display:block;color:#65b5ff;font-size:11px;font-weight:900;letter-spacing:1.8px;margin-bottom:7px}.general-heading h2,.general-profile-heading h3{margin:0}.general-status{display:inline-flex;align-items:center;gap:8px;padding:8px 12px;border:1px solid #245b83;border-radius:999px;background:#0d2740;color:#9ed0ff;font-size:12px;font-weight:800;white-space:nowrap}.general-status i{width:7px;height:7px;border-radius:50%;background:#42d69a;box-shadow:0 0 10px #42d69a}.general-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px}.general-card,.general-profile{min-width:0;padding:20px;border:1px solid #23466d;border-radius:15px;background:linear-gradient(145deg,#122743,#0d1b30)}.general-card-top,.general-profile-heading{display:flex;align-items:center;justify-content:space-between;gap:12px}.general-icon{display:grid;place-items:center;width:38px;height:38px;border-radius:11px;background:#173b60;color:#79bdff;font-size:21px;font-weight:900}.general-kicker{color:#8ba8c8;font-size:10px;font-weight:900;letter-spacing:1.5px}.general-card h3{font-size:19px;margin:17px 0 4px;overflow-wrap:anywhere}.general-card .muted{margin:0}.general-stats{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;margin-top:20px}.general-stats div{padding:12px;border-radius:10px;background:#0a192b;border:1px solid #1e3a5a}.general-stats span,.general-info-line span{display:block;color:#91a8c4;font-size:12px}.general-stats strong{display:block;margin-top:5px;color:#edf6ff;font-size:22px}.general-info-card{background:linear-gradient(145deg,#102d49,#0c1b2e)}.general-info-card h3{margin-top:17px}.general-info-card>.muted{line-height:1.55;min-height:62px}.general-info-line{display:flex;justify-content:space-between;gap:12px;padding:12px 0;border-top:1px solid #24415f}.general-info-line strong{font-size:12px;color:#dcecff}.general-info-line .general-online{color:#56dba5}.general-profile{margin-top:16px;background:#101f34}.general-profile-heading{margin-bottom:10px}.general-profile-heading .muted{margin:6px 0 0}.general-profile form{margin-top:14px}.general-profile .upload-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px}@media(max-width:680px){.general-grid{grid-template-columns:1fr}.general-profile .upload-grid{grid-template-columns:1fr}.general-heading{align-items:flex-start}.general-stats strong{font-size:20px}}\n          .two{display:grid;grid-template-columns:1fr 1fr;gap:14px}.check{display:flex;gap:9px;align-items:center;margin:15px 0}.check input{accent-color:#2589ee;width:17px;height:17px}
          .save{background:linear-gradient(110deg,#1478d4,#299bff);color:white;border:0;border-radius:10px;padding:12px 18px;font-weight:800;cursor:pointer;box-shadow:0 7px 20px rgba(20,120,212,.2)}.section h2{font-size:23px;margin:4px 0 18px}.field input:focus,.field select:focus,.field textarea:focus{outline:2px solid #2589ee;border-color:#2589ee}.status{color:#8fc4ff;min-height:18px;font-size:13px}.stat-value{font-size:20px;font-weight:700;background:#091629;border:1px solid #29496f;border-radius:8px;padding:14px}
          .upload-input{position:absolute;width:1px;height:1px;opacity:0;pointer-events:none}
          .upload-grid{display:grid;grid-template-columns:1fr 1fr;gap:14px;margin:16px 0}
          .upload-card{display:flex!important;align-items:center;gap:13px;min-height:94px;padding:16px;margin:0!important;border:1px dashed #347fd0;border-radius:13px;background:linear-gradient(145deg,#102542,#0b1729);cursor:pointer;transition:.18s ease}
          .upload-card:hover,.upload-card:focus-within{border-color:#69b5ff;background:#142f50;transform:translateY(-2px)}
          .upload-icon{display:grid;place-items:center;flex:0 0 42px;width:42px;height:42px;border-radius:12px;background:#173d67;color:#8fcaff;font-size:23px;font-weight:700}
          .upload-copy{display:flex;flex-direction:column;gap:5px;min-width:0}.upload-copy strong{font-size:14px;color:#e8f1ff}.upload-copy small{font-size:12px;color:#9aacc5}
          .upload-name{margin-left:auto;max-width:110px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#8fc4ff;font-size:12px}
          .upload-preview{display:none;width:36px;height:36px;object-fit:cover;border-radius:9px;border:1px solid #347fd0}
          .profile-save{min-width:170px}.profile-save:disabled{opacity:.65;cursor:wait}
          @media(max-width:680px){.layout{grid-template-columns:1fr}nav{display:grid;grid-template-columns:1fr 1fr}.two,.upload-grid{grid-template-columns:1fr}}
          .layout nav.tab-card-grid{display:grid;grid-template-columns:1fr;gap:32px;padding:0;background:transparent;border:0;box-shadow:none;position:static}.tab-card{width:100%;min-width:0;min-height:414px;padding:40px;border:1px solid #24466f;border-radius:26px;background:#111e33;box-shadow:0 18px 55px rgba(0,0,0,.22);display:flex;flex-direction:column;align-items:flex-start;justify-content:flex-start;gap:32px}.tab-card h3{margin:0;color:#f2f7ff;font-size:clamp(24px,5vw,32px);font-weight:800;overflow-wrap:anywhere}.layout .tab-card .nav{display:grid;place-items:center;width:226px;height:262px;max-width:100%;flex:0 0 auto;margin:0;padding:16px;border:0;border-radius:18px;background:#176fc0;color:#fff;text-align:center;font-size:28px;font-weight:800;transition:filter .15s,transform .15s}.layout .tab-card .nav:hover,.layout .tab-card .nav.active{background:#2589ee;border:0;color:white;filter:brightness(1.06);transform:translateY(-1px)}.layout .panel{display:none}.layout.configuring .tab-card-grid{display:none}.layout.configuring .panel{display:block}.configure-back{margin:0 0 20px;padding:12px 18px;border:1px solid #2866a5;border-radius:10px;background:#102b4b;color:#fff;font-weight:800;cursor:pointer}@media(max-width:680px){body{padding:8px 22px 28px}.layout nav.tab-card-grid{grid-template-columns:1fr}.tab-card{min-height:414px;padding:40px}.layout .tab-card .nav{width:226px;height:262px}}</style></head><body><main><a href="/dashboard">← All servers</a><h1>${escapeHtml(selectedGuild.name)}</h1><p class="muted">Manage Aegis features for this server.</p>
          <div class="layout"><nav class="tab-card-grid"><article class="tab-card"><h3>Overview</h3><button class="nav active" data-tab="overview">Configure</button></article><article class="tab-card"><h3>Levels</h3><button class="nav" data-tab="levels">Configure</button></article><article class="tab-card"><h3>Greetings</h3><button class="nav" data-tab="greetings">Configure</button></article><article class="tab-card"><h3>Automod</h3><button class="nav" data-tab="moderation">Configure</button></article><article class="tab-card"><h3>Role Management</h3><button class="nav" data-tab="roles">Configure</button></article></nav>
          <div class="panel"><button type="button" class="configure-back" id="configure-back">← All features</button>
          <section class="section active" id="overview">
            <div class="general-heading"><div><span class="general-eyebrow">SERVER CONTROL</span><h2>Overview</h2><p class="muted">A quick look at your server and Aegis setup.</p></div><span class="general-status"><i></i> Connected</span></div>
            <div class="general-grid">
              <article class="general-card"><div class="general-card-top"><span class="general-icon">⌂</span><span class="general-kicker">YOUR SERVER</span></div><h3>${escapeHtml(botGuild.name)}</h3><p class="muted">Server overview</p><div class="general-stats">
                <div><span>Members</span><strong>${Number(memberCount).toLocaleString('en-US')}</strong></div>
                <div><span>Text channels</span><strong>${botGuild.channels.cache.filter(x=>x.type===ChannelType.GuildText).size}</strong></div>
                <div><span>Voice channels</span><strong>${botGuild.channels.cache.filter(x=>x.type===ChannelType.GuildVoice).size}</strong></div>
                <div><span>Roles</span><strong>${botGuild.roles.cache.size}</strong></div>
              </div></article>
              <article class="general-card general-info-card"><div class="general-card-top"><span class="general-icon">✦</span><span class="general-kicker">AEGIS STATUS</span></div><h3>Ready for your server</h3><p class="muted">Your dashboard connection is active. Settings you save here apply only to this server.</p>
                <div class="general-info-line"><span>Bot access</span><strong class="general-online">Active</strong></div><div class="general-info-line"><span>Configuration</span><strong>Server-specific</strong></div>
              </article>
            </div>
            <div class="general-profile"><div class="general-profile-heading"><div><span class="general-eyebrow">PERSONALIZE</span><h3>Bot appearance</h3><p class="muted">Choose how Aegis appears inside this Discord server.</p></div><span class="general-icon">◈</span></div>
              ${isServerOwner?`<form id="profile-form"><div class="field"><label>Server nickname</label><input id="botnickname" type="text" maxlength="32" value="${escapeHtml(botMember?.nickname||'')}" placeholder="Use default bot name"></div>
                <div class="upload-grid"><div class="field"><label>Bot avatar</label><input class="upload-input" id="botavatar" type="file" accept="image/png,image/jpeg,image/gif,image/webp"><label class="upload-card" for="botavatar"><span class="upload-icon">↑</span><span class="upload-copy"><strong>Choose avatar</strong><small>PNG, JPG, GIF or WebP · max 7 MB</small></span><img class="upload-preview" id="avatar-preview" alt=""><span class="upload-name" id="avatar-name">No file</span></label></div>
                <div class="field"><label>Bot banner</label><input class="upload-input" id="botbanner" type="file" accept="image/png,image/jpeg,image/gif,image/webp"><label class="upload-card" for="botbanner"><span class="upload-icon">↑</span><span class="upload-copy"><strong>Choose banner</strong><small>PNG, JPG, GIF or WebP · max 7 MB</small></span><img class="upload-preview" id="banner-preview" alt=""><span class="upload-name" id="banner-name">No file</span></label></div></div>
                <p class="muted">These changes affect Aegis only in this server, not its global profile or your server's icon and banner. Leave an image empty to keep it unchanged.</p><button class="save profile-save" id="profile-save" type="submit">Save appearance</button><p class="status" id="profile-status"></p></form>`:`<p class="muted">Bot appearance can only be changed by this server’s owner.</p>`}
            </div>
            <div class="general-profile command-preferences"><div class="general-profile-heading"><div><span class="general-eyebrow">COMMANDS</span><h3>Command usage</h3><p class="muted">Choose how members run Aegis commands in this server.</p></div><span class="general-icon">⌘</span></div>
              <form data-section="commands">
                <div class="field"><label>Command mode</label><select id="command-mode"><option value="both" ${(guildConfig.commandMode||'both')==='both'?'selected':''}>Both slash and prefix</option><option value="slash" ${guildConfig.commandMode==='slash'?'selected':''}>Slash commands only</option><option value="prefix" ${guildConfig.commandMode==='prefix'?'selected':''}>Prefix commands only</option></select></div>
                <div class="field"><label>Message prefix</label><input id="command-prefix" type="text" maxlength="5" value="${escapeHtml(guildConfig.prefix||'!')}" placeholder="!"><p class="muted">Example: !help</p></div>
                <button class="save">Save command settings</button><p class="status"></p>
              </form>
            </div>
          </section>
          <section class="section" id="levels"><h2>Leveling</h2><form data-section="leveling">
          <label class="check"><input id="lev-enabled" type="checkbox" ${level.enabled?'checked':''}> Enable leveling</label>
          <div class="two"><div class="field"><label>Minimum XP per message</label><input id="minxp" type="number" min="1" max="1000" value="${level.xpRange?.min??level.xpPerMessage?.min??15}"></div><div class="field"><label>Maximum XP per message</label><input id="maxxp" type="number" min="1" max="1000" value="${level.xpRange?.max??level.xpPerMessage?.max??25}"></div></div>
          <div class="field"><label>XP cooldown (seconds)</label><input id="cooldown" type="number" min="0" max="3600" value="${level.xpCooldown??20}"></div>
          <label class="check"><input id="announce" type="checkbox" ${level.announceLevelUp!==false?'checked':''}> Announce level-ups</label>
          <div class="field"><label>Level-up message</label><textarea id="levelmsg">${escapeHtml(level.levelUpMessage||'{user} has leveled up to level {level}!')}</textarea><p class="muted">Placeholders: {user}, {level}, {xp}, {xpNeeded}</p></div>
          <div class="field"><label>Announcement channel</label><select id="levelchannel">${opts(channels,level.levelUpChannel,'Use server default')}</select></div><button class="save">Save level settings</button><p class="status"></p></form></section>
          <section class="section" id="greetings"><h2>Welcome & goodbye</h2><form data-section="greetings">
          <h3>Welcome</h3><label class="check"><input id="wenabled" type="checkbox" ${welcomeConfig.enabled?'checked':''}> Enable welcome messages</label>
          <div class="field"><label>Welcome channel</label><select id="wchannel">${opts(channels,welcomeConfig.channelId,'Choose a channel')}</select></div>
          <div class="field"><label>Welcome message</label><textarea id="wmessage">${escapeHtml(welcomeConfig.welcomeMessage||'Welcome {user} to {server}!')}</textarea><p class="muted">Placeholders: {user}, {server}, {memberCount}</p></div>
          <label class="check"><input id="wping" type="checkbox" ${welcomeConfig.welcomePing?'checked':''}> Mention joining member</label>
          <hr style="border-color:#203b60;margin:24px 0"><h3>Goodbye</h3><label class="check"><input id="genabled" type="checkbox" ${welcomeConfig.goodbyeEnabled?'checked':''}> Enable goodbye messages</label>
          <div class="field"><label>Goodbye channel</label><select id="gchannel">${opts(channels,welcomeConfig.goodbyeChannelId,'Choose a channel')}</select></div>
          <div class="field"><label>Goodbye message</label><textarea id="gmessage">${escapeHtml(welcomeConfig.leaveMessage||'{user} has left the server.')}</textarea></div>
          <label class="check"><input id="gping" type="checkbox" ${welcomeConfig.goodbyePing?'checked':''}> Mention leaving member</label>
          <button class="save">Save greeting settings</button><p class="status"></p></form></section>
          <section class="section" id="roles"><h2>Role Management</h2>
          <p class="muted">Configure self-assignable roles and automatic roles for new members.</p>
          <div class="two">
            <div class="field"><div class="stat-value">Reaction Roles</div>
              <p class="muted">Create and publish a reaction-role panel directly from this dashboard.</p>
              <form id="rr-setup-form">
                <div class="field"><label>Post panel in</label><select id="rr-channel" required>${channels.filter(x=>[ChannelType.GuildText,ChannelType.GuildAnnouncement].includes(botGuild.channels.cache.get(x.id)?.type)).map(x=>'<option value="'+escapeHtml(x.id)+'">#'+escapeHtml(x.name)+'</option>').join('')}</select></div>
                <div class="field"><label>Panel title</label><input id="rr-title" type="text" maxlength="256" required placeholder="Choose your roles"></div>
                <div class="field"><label>Description</label><textarea id="rr-description" maxlength="4000" required placeholder="Select the roles you want from the menu below."></textarea></div>
                <div class="field"><div class="role-picker-heading"><label>Selectable roles</label><span class="role-count" id="rr-role-count">0 / 5 selected</span></div><div class="role-picker" id="rr-roles">${roles.map(x=>'<label class="role-option"><input type="checkbox" value="'+escapeHtml(x.id)+'"><span class="role-swatch" style="--role-color:'+escapeHtml(x.color)+'"></span>'+(x.iconUrl?'<img class="role-icon" src="'+escapeHtml(x.iconUrl)+'" alt="">' :(x.emoji?'<span class="role-emoji">'+escapeHtml(x.emoji)+'</span>':'<span class="role-emoji role-emoji-empty">●</span>'))+'<span class="role-option-name" style="--role-color:'+escapeHtml(x.color)+'">'+escapeHtml(x.name)+'</span><span class="role-checkmark">✓</span></label>').join('')}</div><p class="muted">Select up to five roles. Each role shows its Discord color and icon or emoji, when available.</p></div>
                <button class="save" type="submit">Publish reaction-role panel</button><p class="status" id="rr-status"></p>
              </form>
              <div class="rr-example-wrap">
                <div class="rr-example-heading">Example panel preview <span>LIVE DEMO</span></div>
                <div class="rr-example-discord">
                  <div class="rr-example-avatar">A</div>
                  <div class="rr-example-content">
                    <div class="rr-example-author">Aegis <small>APP</small> <time>now</time></div>
                    <div class="rr-example-embed" id="rr-demo-card">
                      <div class="rr-example-title" id="rr-demo-title"></div>
                      <div class="rr-example-description" id="rr-demo-description"></div>
                      <div class="rr-example-select" id="rr-demo-select">☷　Select your roles　⌄</div><div class="rr-example-options" id="rr-demo-options"><div class="rr-example-option" id="rr-demo-announcement">📢 <span>Announcements</span><b>✓</b></div></div>
                    </div>
                  </div>
                </div>
                <p class="muted">Watch how a reaction-role panel can look when published.</p>
              </div>
              <hr style="border-color:#203b60;margin:24px 0">
              <p class="muted">Manage or delete existing panels with <code>/reactroles dashboard</code>.</p>
            </div>
            <div class="stat-value">Autorole</div>
              <p class="muted">Choose one or more safe roles to assign when someone joins.</p>
              <form data-section="roles">
                <label class="check"><input id="ar-enabled" type="checkbox" ${welcomeConfig.roleIds?.length?'checked':''}> Enable autorole</label>
                <div class="field"><div class="role-picker-heading"><label>Roles to assign on join</label><span class="role-count" id="ar-role-count">${(welcomeConfig.roleIds||[]).length} / 10 selected</span></div><div class="role-picker" id="autoroles">${roles.map(x=>'<label class="role-option"><input type="checkbox" value="'+escapeHtml(x.id)+'" '+((welcomeConfig.roleIds||[]).includes(x.id)?'checked':'')+'><span class="role-swatch" style="--role-color:'+escapeHtml(x.color)+'"></span>'+(x.iconUrl?'<img class="role-icon" src="'+escapeHtml(x.iconUrl)+'" alt="">':(x.emoji?'<span class="role-emoji">'+escapeHtml(x.emoji)+'</span>':'<span class="role-emoji role-emoji-empty">●</span>'))+'<span class="role-option-name" style="--role-color:'+escapeHtml(x.color)+'">'+escapeHtml(x.name)+'</span><span class="role-checkmark">✓</span></label>').join('')}</div><p class="muted">Select up to ten roles. Their names and color accents match the roles in your Discord server.</p></div>
                <div class="field"><label>Assignment delay (seconds)</label><input id="ar-delay" type="number" min="0" max="300" value="${Number(welcomeConfig.autoRoleDelay)||0}"></div>
                <button class="save">Save autorole</button><p class="status"></p>
              </form>
              <div class="rr-example-wrap" style="margin-top:22px">
                <div class="rr-example-heading">Autorole notification preview <span>DESKTOP DEMO</span></div>
                <div class="ar-pc-discord">
                  <div class="ar-pc-servers"><div class="ar-pc-server active">T</div><div class="ar-pc-server">🎮</div><div class="ar-pc-server">🌐</div></div>
                  <aside class="ar-pc-channels"><div class="ar-pc-server-name">James server <span>⌄</span></div><div class="ar-pc-channel-group">TEXT CHANNELS <b>＋</b></div><div class="ar-pc-channel active">#　general</div><div class="ar-pc-user"><span class="ar-pc-user-avatar">n</span><span><b>newmember</b><small>Online</small></span></div></aside>
                  <section class="ar-pc-main"><header class="ar-pc-header"><b>general</b><i>🔍　📌　👤</i></header>
                    <div class="ar-pc-messages">
                      <div class="ar-pc-message"><div class="ar-pc-avatar ar-avatar-alex">J</div><div><div class="ar-pc-author">James</div><p>What are we playing tonight?</p></div></div>
                      <div class="ar-pc-message"><div class="ar-pc-avatar ar-avatar-new">n</div><div><div class="ar-pc-author">NewMember</div><p>we hope you brought some pizza!</p></div></div>
                      <div class="ar-pc-message"><div class="ar-pc-avatar ar-avatar-new">n</div><div><div class="ar-pc-author">NewMember</div><p id="ar-demo-typed" class="ar-pc-typing"></p></div></div>
                    </div>
                    <div class="ar-pc-composer">＋　Message #general <i>🎁　GIF　😊</i></div>
                  </section>
                  <aside class="ar-pc-members"><b>ONLINE — 2</b><div><span class="ar-pc-dot"></span> James</div><div><span class="ar-pc-dot"></span> newmember</div><b>APPS — 1</b><div><img class="ar-aegis-avatar" src="${this.user?.displayAvatarURL?.({extension:'png',size:64})||''}" alt=""> Aegis</div></aside>
                  <div class="ar-pc-toast" id="ar-demo-notice"><img class="ar-aegis-toast-avatar" src="${this.user?.displayAvatarURL?.({extension:'png',size:64})||''}" alt=""><div><strong>Aegis <small>APP</small></strong><p>you just got the <b>member</b> role!</p></div></div>
                </div>
                <style>
                  .ar-pc-discord{height:350px;opacity:1;transition:opacity .8s ease;display:grid;grid-template-columns:48px 178px minmax(0,1fr) 145px;position:relative;overflow:hidden;border:1px solid #27364c;border-radius:10px;background:#313338;color:#dbdee1;font:12px/1.4 Arial,sans-serif}
                  .ar-pc-discord.ar-demo-fade{opacity:0}.ar-pc-servers{background:#1e1f22;padding:10px 7px;display:flex;flex-direction:column;gap:9px}.ar-pc-server{width:33px;height:33px;border-radius:50%;background:#343b49;display:grid;place-items:center}.ar-pc-server.active{background:#1765c1;border-radius:11px}
                  .ar-pc-channels{background:#2b2d31;position:relative;padding:12px 9px}.ar-pc-server-name{font-weight:700;font-size:13px;padding-bottom:18px;border-bottom:1px solid #202126}.ar-pc-server-name span{float:right}.ar-pc-channel-group{font-size:9px;color:#949ba4;margin:18px 0 7px}.ar-pc-channel-group b{float:right}.ar-pc-channel{padding:7px 6px;color:#b5bac1;border-radius:5px}.ar-pc-channel.active{background:#404249;color:white}.ar-pc-user{position:absolute;bottom:0;left:0;right:0;background:#232428;padding:9px;display:flex;align-items:center;gap:8px}.ar-pc-user-avatar{width:27px;height:27px;border-radius:50%;background:#2876bd;display:grid;place-items:center}.ar-pc-user small{display:block;color:#949ba4;font-size:9px}
                  .ar-pc-main{min-width:0;display:flex;flex-direction:column;background:#313338}.ar-pc-header{height:43px;flex-shrink:0;border-bottom:1px solid #25262a;display:flex;align-items:center;padding:0 13px;gap:12px}.ar-pc-header span{color:#949ba4;font-size:10px}.ar-pc-header i{margin-left:auto;font-style:normal}.ar-pc-messages{padding:18px 14px;flex:1;opacity:1!important;transition:none!important}.ar-pc-message{display:flex;gap:10px;margin-bottom:18px;opacity:1}.ar-pc-message:not(.ar-pc-aegis-message){opacity:1!important;transform:none!important;transition:none!important}.ar-pc-avatar{width:32px;height:32px;border-radius:50%;display:grid;place-items:center;color:white;flex-shrink:0}.ar-avatar-alex{background:#6c55a5}.ar-avatar-new{background:#2379bd}.ar-pc-author{font-weight:700;color:#f2f3f5}.ar-pc-author small{font-weight:400;color:#949ba4;margin-left:8px;font-size:9px}.ar-pc-message p{margin:4px 0;color:#dbdee1}.ar-pc-join{border-top:1px solid #3b3d44;padding-top:9px;margin:3px 0 14px;color:#949ba4;font-size:10px}.ar-pc-composer{margin:0 13px 13px;background:#383a40;border-radius:7px;padding:10px;color:#949ba4}.ar-pc-composer i{float:right;font-style:normal}
                  .ar-pc-members{background:#2b2d31;padding:16px 9px;color:#b5bac1;font-size:10px}.ar-pc-members>b{display:block;color:#949ba4;font-size:9px;margin:5px 0 12px}.ar-pc-members>div{display:flex;align-items:center;gap:7px;margin:10px 0}.ar-pc-dot{width:8px;height:8px;background:#23a559;border-radius:50%}.ar-aegis-avatar{width:22px;height:22px;border-radius:50%;object-fit:cover}
                  .ar-pc-toast{position:absolute;z-index:5;top:9px;left:241px;right:155px;display:flex;align-items:center;gap:10px;padding:10px 12px;background:#202f43;border:1px solid #3988d5;border-radius:8px;box-shadow:0 8px 22px #0009;transform:translateY(-150%);opacity:0;transition:transform .65s cubic-bezier(.2,.85,.25,1),opacity .3s ease;color:#f2f3f5}.ar-pc-toast.show{transform:translateY(0);opacity:1}.ar-aegis-toast-avatar{width:34px;height:34px;border-radius:50%;object-fit:cover}.ar-pc-toast strong{font-size:12px}.ar-pc-toast small{font-size:8px;color:#9fcaff;margin-left:5px}.ar-pc-toast p{margin:3px 0;font-size:11px}.ar-pc-toast p b{color:#75b8ff}.ar-pc-toast>span{margin-left:auto;color:#aab4c2}
                  @media(max-width:650px){.ar-pc-discord{min-width:700px}.rr-example-wrap{overflow-x:auto}}
                </style>
                <p class="muted">Desktop Discord-style preview: newmember joins, sends a message, and Aegis shows the assigned-role notification using its real bot avatar.</p>
              </div>
            </div>
          </div>
          </section>\n          <section class="section" id="moderation"><h2>Automod</h2><form data-section="moderation">
          <label class="check"><input id="am-enabled" type="checkbox" ${guildConfig.autoModeration?.enabled?'checked':''}> Enable message auto moderation</label>
          <div class="general-card" style="margin:14px 0;padding:17px">
            <h3 style="margin:0 0 7px">Scam Nuker</h3>
            <p class="muted">Turn this rule on and Aegis automatically checks messages against its built-in scam and server-abuse detection signatures. No manual word lists needed. The signature pack is maintained internally and improves with bot updates.</p>
            <label class="check"><input id="am-scam-nuker" type="checkbox" ${guildConfig.autoModeration?.scamNuker!==false?'checked':''}> Enable Scam Nuker</label>
          </div>
          <div class="general-card" style="margin:14px 0;padding:17px">
            <h3 style="margin:0 0 7px">Hard Keywords</h3>
            <p class="muted">Automatically blocks severe slurs and hateful language, sexually explicit messages, and suspicious phishing links. Aegis uses built-in detection; no custom word list is required.</p>
            <label class="check"><input id="am-hard-keywords" type="checkbox" ${guildConfig.autoModeration?.hardKeywords===true?'checked':''}> Enable Hard Keywords</label>
          </div>
          <h3>Spam protection</h3><label class="check"><input id="am-pings" type="checkbox" ${guildConfig.autoModeration?.spamPing!==false?'checked':''}> Block spam pings</label>
          <label class="check"><input id="am-text" type="checkbox" ${guildConfig.autoModeration?.spamText!==false?'checked':''}> Block repeated spam text</label>
          <div class="field"><label>Moderation log channel</label><select id="logchannel">${opts(channels,guildConfig.logChannelId,'No channel')}</select></div>
          <button class="save">Save auto moderation</button><p class="status"></p></form></section>
          </div></div></main><script>
          const gid=${JSON.stringify(guildId)}, val=id=>document.getElementById(id).value, on=id=>document.getElementById(id).checked;
          const dashboardLayout=document.querySelector('.layout');document.querySelectorAll('.nav[data-tab]').forEach(b=>b.addEventListener('click',()=>{document.querySelectorAll('.nav').forEach(x=>x.classList.toggle('active',x===b));document.querySelectorAll('.section').forEach(x=>x.classList.toggle('active',x.id===b.dataset.tab));dashboardLayout.classList.add('configuring');document.getElementById('configure-back').focus();window.scrollTo({top:0,behavior:'smooth'});}));document.getElementById('configure-back').addEventListener('click',()=>{dashboardLayout.classList.remove('configuring');window.scrollTo({top:0,behavior:'smooth'});});
          const profileForm=document.getElementById('profile-form');
          if(profileForm){
            const wireUpload=(inputId,nameId,previewId)=>{const input=document.getElementById(inputId),name=document.getElementById(nameId),preview=document.getElementById(previewId);input.addEventListener('change',()=>{const file=input.files[0];name.textContent=file?file.name:'No file';if(preview){if(file){preview.src=URL.createObjectURL(file);preview.style.display='block';}else{preview.removeAttribute('src');preview.style.display='none';}}});};
            wireUpload('botavatar','avatar-name','avatar-preview');wireUpload('botbanner','banner-name','banner-preview');
            profileForm.addEventListener('submit',async e=>{e.preventDefault();const status=document.getElementById('profile-status'),save=document.getElementById('profile-save');status.textContent='Saving…';save.disabled=true;const readFile=input=>new Promise((resolve,reject)=>{const file=input.files[0];if(!file)return resolve(undefined);if(file.size>7*1024*1024)return reject(new Error('Each image must be under 7 MB.'));const reader=new FileReader();reader.onload=()=>resolve(reader.result);reader.onerror=()=>reject(new Error('Could not read the selected image.'));reader.readAsDataURL(file);});try{const data={nickname:document.getElementById('botnickname').value};const avatar=await readFile(document.getElementById('botavatar'));const banner=await readFile(document.getElementById('botbanner'));if(avatar!==undefined)data.avatar=avatar;if(banner!==undefined)data.banner=banner;const response=await fetch('/dashboard/server/'+encodeURIComponent(gid)+'/profile',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});const result=await response.json();if(!response.ok||!result.success)throw new Error(result.error||'Could not save profile.');status.textContent='Bot profile saved for this server!';}catch(error){status.textContent=error.message;}finally{save.disabled=false;}});
          }
          const bindRolePicker=(pickerId,countId,limit)=>{const picker=document.getElementById(pickerId),counter=document.getElementById(countId);if(!picker||!counter)return;const update=()=>{const checked=picker.querySelectorAll('input:checked');counter.textContent=checked.length+' / '+limit+' selected';};picker.addEventListener('change',e=>{const checked=picker.querySelectorAll('input:checked');if(checked.length>limit&&e.target.checked)e.target.checked=false;update();});update();};
          bindRolePicker('rr-roles','rr-role-count',5);bindRolePicker('autoroles','ar-role-count',10);
          (function animateReactionRoleExample(){
            const title=document.getElementById('rr-demo-title'),description=document.getElementById('rr-demo-description'),card=document.getElementById('rr-demo-card'),select=document.getElementById('rr-demo-select'),options=document.getElementById('rr-demo-options'),announcement=document.getElementById('rr-demo-announcement');
            if(!title||!description||!card||!select||!options||!announcement)return;
            const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
            const type=async(el,value)=>{for(let i=0;i<value.length;i++){el.textContent=value.slice(0,i+1);await wait(58);}};
            (async()=>{while(true){
              card.classList.remove('rr-fading');options.classList.remove('rr-open');announcement.classList.remove('rr-picked');select.textContent='☷　Select your roles　⌄';title.textContent='';description.textContent='';
              await wait(450);await type(title,'choose your ping roles');await wait(350);
              await type(description,'announcements - get pinged about announcements');await wait(1200);
              select.textContent='☷　Select your roles　⌃';options.classList.add('rr-open');await wait(650);
              announcement.classList.add('rr-picked');await wait(900);
              options.classList.remove('rr-open');select.textContent='📢　Announcements selected　⌄';await wait(1800);
              card.classList.add('rr-fading');await wait(750);
            }})();
          })();
          const arDemo=document.querySelector('.ar-pc-discord');
          if(arDemo){
            const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
            const typing=arDemo.querySelector('#ar-demo-typed');
            const notice=arDemo.querySelector('#ar-demo-notice');
            if(!typing||!notice)console.error('Autorole preview animation elements are missing.');
            else {
            const send=async(text)=>{typing.textContent='';for(let n=1;n<=text.length;n++){typing.textContent=text.slice(0,n);await pause(85);}await pause(450);};
            const replay=async()=>{
              typing.textContent='';notice.classList.remove('show');arDemo.classList.remove('ar-demo-fade');
              await pause(900);
              await send('Hey everyone');
              await pause(450);
              notice.classList.add('show');
              await pause(2400);
              notice.classList.remove('show');
              await pause(500);
              arDemo.classList.add('ar-demo-fade');
              await pause(850);
              typing.textContent='';
              notice.classList.remove('show');
              arDemo.classList.remove('ar-demo-fade');
              await pause(900);
            };
            (async()=>{while(true)await replay();})();
            }
          }
          const rrForm=document.getElementById('rr-setup-form');
          if(rrForm)rrForm.addEventListener('submit',async e=>{e.preventDefault();const status=document.getElementById('rr-status'),button=rrForm.querySelector('button[type=submit]'),roleIds=Array.from(document.querySelectorAll('#rr-roles input:checked')).map(x=>x.value);if(roleIds.length<1||roleIds.length>5){status.textContent='Choose between 1 and 5 roles.';return;}button.disabled=true;status.textContent='Publishing panel…';try{const r=await fetch('/dashboard/server/'+encodeURIComponent(gid)+'/reaction-roles',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({channelId:val('rr-channel'),title:val('rr-title'),description:val('rr-description'),roleIds})});const j=await r.json();if(!r.ok||!j.success)throw new Error(j.error||'Could not create panel.');status.innerHTML='Panel published! <a href="'+j.url+'" target="_blank" rel="noopener">Open message</a>';rrForm.reset();}catch(err){status.textContent=err.message;}finally{button.disabled=false;}});
          document.querySelectorAll('form[data-section]').forEach(form=>form.addEventListener('submit',async e=>{e.preventDefault();const s=form.querySelector('.status'),section=form.dataset.section;let data;
          if(section==='commands')data={section,commandMode:val('command-mode'),prefix:val('command-prefix')};
          else if(section==='leveling')data={section,enabled:on('lev-enabled'),minXp:val('minxp'),maxXp:val('maxxp'),cooldown:val('cooldown'),announce:on('announce'),levelUpMessage:val('levelmsg'),levelUpChannel:val('levelchannel')};
          else if(section==='greetings')data={section,welcomeEnabled:on('wenabled'),welcomeChannel:val('wchannel'),welcomeMessage:val('wmessage'),welcomePing:on('wping'),goodbyeEnabled:on('genabled'),goodbyeChannel:val('gchannel'),goodbyeMessage:val('gmessage'),goodbyePing:on('gping')};
          else if(section==='roles')data={section,enabled:on('ar-enabled'),roleIds:Array.from(document.querySelectorAll('#autoroles input:checked')).map(x=>x.value),delay:val('ar-delay')};
          else data={section,enabled:on('am-enabled'),scamNuker:on('am-scam-nuker'),hardKeywords:on('am-hard-keywords'),spamPing:on('am-pings'),spamText:on('am-text'),logChannel:val('logchannel')};
          s.textContent='Saving…';try{const r=await fetch('/dashboard/server/'+encodeURIComponent(gid)+'/settings',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});const j=await r.json();if(!r.ok||!j.success)throw new Error(j.error||'Save failed');s.textContent='Saved successfully.';}catch(err){s.textContent=err.message;}}));
          </script></body></html>`);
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
      return res.redirect('/dashboard');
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