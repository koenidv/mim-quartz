import express from 'express';
import session from 'express-session';
import passport from 'passport';
import { Strategy as GoogleStrategy } from 'passport-google-oauth20';
import pg from 'pg';
import connectPgSimple from 'connect-pg-simple';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import fs from 'fs';
import { minimatch } from 'minimatch';
import { exec } from 'child_process';
import crypto from 'crypto';
import { PostHog } from 'posthog-node';
import { createPreppedPromoCode, sendAccessGrantedEmail } from './email';
import { ChatStore } from './chat/retrieval';
import { registerChatRoutes } from './chat/index';
import { registerChatAdmin } from './chat/admin';
import { registerMcp } from './mcp';
import { isSameOrigin } from './chat/http';
import { agentIsWatching, registerAgentApi } from './agent-api';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const projectRoot = process.cwd();
const configPath = path.join(projectRoot, 'quartz.config.ts');

function getOutputDir() {
  try {
    if (!fs.existsSync(configPath)) return 'public';
    const content = fs.readFileSync(configPath, 'utf-8');
    const match = content.match(/outputDir:\s*["']([^"']+)["']/);
    return match ? match[1] : 'public';
  } catch (err) {
    console.error('Error reading outputDir from config:', err);
    return 'public';
  }
}

const publicDir = path.resolve(projectRoot, getOutputDir());

dotenv.config();

const phClient = new PostHog(process.env.NEXT_PUBLIC_POSTHOG_KEY || 'dummy_key', { host: 'https://igel.koeni.dev' });

// Known crawler / scraper user agents. Used only to tag analytics events (not to block anything).
const BOT_UA_PATTERNS: Array<[RegExp, string]> = [
  [/meta-externalagent|facebookexternalhit|facebot/i, 'meta'],
  [/googlebot|google-extended|googleother|adsbot-google/i, 'google'],
  [/bingbot|bingpreview/i, 'bing'],
  [/gptbot|chatgpt-user|oai-searchbot/i, 'openai'],
  [/claudebot|claude-web|anthropic-ai/i, 'anthropic'],
  [/bytespider|petalbot|baiduspider|yandex|semrush|ahrefs|mj12bot|dotbot|amazonbot|applebot/i, 'other-crawler'],
  [/curl\/|wget\/|python-requests|python-urllib|go-http-client|node-fetch|axios|scrapy|headless|phantomjs|puppeteer|playwright/i, 'script'],
  [/bot|crawler|spider|scraper/i, 'generic-bot'],
];

function detectBot(userAgent: string | undefined): { is_bot: boolean; bot_name: string | null } {
  if (!userAgent) return { is_bot: true, bot_name: 'no-user-agent' };
  for (const [re, name] of BOT_UA_PATTERNS) if (re.test(userAgent)) return { is_bot: true, bot_name: name };
  return { is_bot: false, bot_name: null };
}

function shouldTrackPlainEmail(): boolean {
  const val = (
    process.env.POSTHOG_PLAIN_EMAIL ||
    process.env.POSTHOG_TRACK_PLAIN_EMAIL ||
    process.env.POSTHOG_PLAIN_EMAILS ||
    process.env.POSTHOG_TRACK_PLAIN_EMAILS ||
    ''
  ).toLowerCase().trim();
  return val === 'true' || val === '1' || val === 'yes';
}

function getUserId(email: string): string {
  if (!email) return 'anonymous';
  const cleanEmail = email.toLowerCase().trim();
  return crypto.createHash('sha256').update(cleanEmail).digest('hex');
}

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const PgSession = connectPgSimple(session);
const app = express();
const port = process.env.PORT || 3000;

// Canonicalise the request path ONCE, before any auth/route checks, so that variants like
// `//x`, `/./x`, `/a%2f..%2fb` or `%49` encodings can't slip past exact-match and glob checks.
app.use((req, res, next) => {
  const qIndex = req.url.indexOf('?');
  const rawPath = qIndex >= 0 ? req.url.slice(0, qIndex) : req.url;
  const query = qIndex >= 0 ? req.url.slice(qIndex) : '';
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return res.status(400).send('Bad Request');
  }
  if (decoded.includes('\0') || decoded.includes('\\')) return res.status(400).send('Bad Request');
  const segments = decoded.split('/');
  if (segments.some(s => s === '..')) return res.status(400).send('Bad Request');
  const clean = segments.filter(s => s !== '' && s !== '.');
  const trailingSlash = decoded.length > 1 && decoded.endsWith('/') && clean.length > 0;
  req.url = '/' + clean.map(encodeURIComponent).join('/') + (trailingSlash ? '/' : '') + query;
  next();
});

app.use(express.urlencoded({ extended: true }));

app.get('/health', (req, res) => res.send('OK'));

app.use(session({
  store: new PgSession({ pool, tableName: 'session' }),
  secret: process.env.SESSION_SECRET || 'quartz-secret',
  resave: false,
  saveUninitialized: false,
  cookie: {
    maxAge: 30 * 24 * 60 * 60 * 1000,
    // Blocks cross-site POSTs from carrying the session (CSRF), keeps top-level login redirects working.
    sameSite: 'lax',
    // Only enable once `trust proxy` is configured, otherwise the cookie is never set behind TLS proxies.
    secure: process.env.COOKIE_SECURE === 'true',
  }
}));
app.use(passport.initialize());
app.use(passport.session());

function isRouteProtected(reqPath: string) {
  const decodedPath = decodeURIComponent(reqPath.split('?')[0]);
  const urlPath = decodedPath.startsWith('/') ? decodedPath.substring(1) : decodedPath;
  const protectedRoutes = getProtectedRoutes();
  return protectedRoutes.some(pattern => {
    const tests = [urlPath, urlPath + '.html', path.join(urlPath, 'index.html')];
    return tests.some(p => minimatch(p, pattern, { dot: true, nocase: true }));
  });
}

let strippedContentIndexCache: { mtimeMs: number; json: string } | null = null;

/** contentIndex.json without note text (and without descriptions of protected notes). */
function getStrippedContentIndex(): string | null {
  const indexPath = path.join(publicDir, 'static', 'contentIndex.json');
  try {
    const { mtimeMs } = fs.statSync(indexPath);
    if (strippedContentIndexCache?.mtimeMs === mtimeMs) return strippedContentIndexCache.json;
    const data = JSON.parse(fs.readFileSync(indexPath, 'utf-8')) as Record<string, any>;
    for (const [slug, entry] of Object.entries(data)) {
      if (!entry || typeof entry !== 'object') continue;
      entry.content = '';
      delete entry.richContent;
      let protectedSlug = true; // fail closed if the slug can't be decoded
      try { protectedSlug = isRouteProtected('/' + slug); } catch {}
      if (protectedSlug) entry.description = '';
    }
    const json = JSON.stringify(data);
    strippedContentIndexCache = { mtimeMs, json };
    return json;
  } catch (err) {
    console.error('[Auth] Error building stripped content index:', err);
    return null;
  }
}

async function notifyAdminOfAccessRequest() {
  if (agentIsWatching()) return;
  try {
    await fetch('https://ntfy.sh/koeni-mgmt-access', {
      method: 'POST',
      body: 'New access request received. Review at: https://management.koeni.dev/admin',
      headers: {
        'Title': 'New Access Request',
        'Priority': 'high',
        'Tags': 'locked'
      }
    });
  } catch (err) {
    console.error('[Auth] Error notifying admin:', err);
  }
}

// Global middleware to handle auth and routing
app.use(async (req, res, next) => {
  const outputFolderName = path.basename(getOutputDir());
  
  // Normalize path: if it starts with the output folder name, strip it
  // This handles cases where the proxy does NOT strip the prefix.
  if (req.path.startsWith(`/${outputFolderName}/`)) {
    req.url = req.url.substring(outputFolderName.length + 1);
  } else if (req.path === `/${outputFolderName}`) {
    // Redirect /out to /out/ to ensure relative paths work in the browser
    return res.redirect(301, `/${outputFolderName}/`);
  }

  const reqPath = req.path;
  
  if (process.env.DEBUG) {
    console.log(`[Auth] Request: ${req.method} ${req.originalUrl} -> Resolved Path: ${reqPath}`);
  }

  const hasBlockCookie = req.headers.cookie?.includes('blocked_device=1');
  const isLoggedIn = req.isAuthenticated();
  const userRole = isLoggedIn ? (req.user as any)?.role : null;

  if (hasBlockCookie && isLoggedIn && userRole !== 'blocked') {
    res.clearCookie('blocked_device', { path: '/' });
  }

  if (isLoggedIn && userRole === 'blocked' && reqPath !== '/logout') {
    res.cookie('blocked_device', '1', {
      maxAge: 10 * 365 * 24 * 60 * 60 * 1000,
      httpOnly: true,
      path: '/'
    });
    return res.status(200).send('<!DOCTYPE html><html><head><title>Flo\'s Notes</title></head><body></body></html>');
  }

  const isAuthRoute = reqPath.startsWith('/auth/');
  if (hasBlockCookie && !isAuthRoute && (!isLoggedIn || userRole === 'blocked')) {
    return res.status(200).send('<!DOCTYPE html><html><head><title>Flo\'s Notes</title></head><body></body></html>');
  }

  // 0. The content index holds the full text of every note (incl. protected ones).
  //    Only approved users get the full file; everyone else gets titles/links/tags only.
  if (reqPath === '/static/contentIndex.json') {
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Vary', 'Cookie');
    if (isLoggedIn && (userRole === 'approved' || userRole === 'admin')) {
      return res.sendFile(path.join(publicDir, 'static', 'contentIndex.json'));
    }
    const stripped = getStrippedContentIndex();
    if (!stripped) return res.status(404).send('Not Found');
    return res.type('application/json').send(stripped);
  }

  // 1. Skip auth for internal system routes and common Quartz assets
  const isSystemRoute =
    reqPath.startsWith('/auth/') || 
    reqPath === '/health' || 
    reqPath === '/logout' || 
    reqPath === '/request-access' || 
    reqPath.startsWith('/admin') || 
    reqPath.startsWith('/api/secure-callouts/') ||
    reqPath.startsWith('/api/chat') ||
    reqPath.startsWith('/api/prepped/') ||
    reqPath === '/mcp' ||
    reqPath === '/unauthorized';

  const isPublicAsset = 
    reqPath === '/index.css' ||
    reqPath === '/robots.txt' ||
    reqPath === '/llms.txt' ||
    reqPath === '/sitemap.xml' ||
    reqPath === '/index.xml' ||
    reqPath.startsWith('/static/') ||
    reqPath.endsWith('.js') ||
    reqPath.endsWith('.css') ||
    reqPath.endsWith('.png') ||
    reqPath.endsWith('.webp') ||
    reqPath.endsWith('.ico');

  if (isSystemRoute) {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  }

  if (isSystemRoute || isPublicAsset) {
    // For public assets, we still need to check if the specific file is protected
    if (!isRouteProtected(reqPath)) {
      return next();
    }
  }

  const isProtected = isRouteProtected(reqPath);

  // 2. Fast Path for non-protected static assets (images, scripts, etc.)
  const ext = path.extname(reqPath).toLowerCase();
  const isStaticAsset = ext && ext !== '.html';
  
  if (isStaticAsset && !isProtected) {
    return express.static(publicDir)(req, res, next);
  }

  // 3. Authorization Logic for Pages and Protected Assets
  if (isProtected) {
    if (!req.isAuthenticated()) {
      console.log(`[Auth] Protected route hit (unauthenticated): ${req.originalUrl}. Setting returnTo and redirecting to login.`);
      
      const cookies = req.headers.cookie;
      let distinctId = 'anonymous';
      if (cookies && cookies.includes('ph_')) {
        try {
          const match = cookies.match(/ph_[^_]+_posthog=([^;]+)/);
          if (match) {
            const phData = JSON.parse(decodeURIComponent(match[1]));
            distinctId = phData.distinct_id || 'anonymous';
          }
        } catch (e) {
          console.error('Failed to parse PostHog cookie', e);
        }
      }
      
      const clientIp = (req.headers['x-forwarded-for'] as string)?.split(',')[0].trim() || req.ip || req.socket.remoteAddress;
      const userAgent = req.headers['user-agent'];
      const referer = req.headers['referer'];

      phClient.capture({
        distinctId: distinctId,
        event: 'protected_page_blocked',
        properties: {
          path: req.originalUrl,
          $user_agent: userAgent,
          $ip: clientIp,
          referer: referer,
          ...detectBot(userAgent),
          // Anonymous server-side hits should not create a shared "anonymous" person profile
          ...(distinctId === 'anonymous' ? { $process_person_profile: false } : {})
        }
      });

      res.setHeader('X-Robots-Tag', 'noindex, nofollow');
      (req.session as any).returnTo = req.originalUrl;
      return req.session.save((err) => {
        if (err) console.error('[Auth] Session save error in middleware:', err);
        res.redirect('/auth/google');
      });
    }

    const user = req.user as any;
    if (user.role !== 'admin' && user.role !== 'approved') {
      console.log(`[Auth] Protected route hit (unapproved): ${req.originalUrl} by ${user.email}`);
      
      // Automatically request access if not already done
      if (!user.access_requested) {
        try {
          await pool.query('UPDATE users SET access_requested = true WHERE email = $1', [user.email]);
          user.access_requested = true;
          console.log(`[Auth] Automatically requested access for ${user.email}`);

          phClient.capture({
            distinctId: getUserId(user.email),
            event: 'access_requested',
            properties: {
              role: user.role,
              automatic: true,
              path: req.originalUrl,
              ...(shouldTrackPlainEmail() ? { email: user.email.toLowerCase().trim() } : {})
            }
          });

          await notifyAdminOfAccessRequest();
        } catch (err) {
          console.error('[Auth] Error automatically requesting access:', err);
        }
      }

      const content = `<h1 style="color: black;">Request Pending</h1>
                       <p>Your access request has been automatically submitted and is being reviewed.</p>
                       <p>Please check back later or send me a message if you believe you should already have access.</p>`;
      
      return res.status(403).send(renderPage('Flo\'s Notes: Access Pending', `<div class="card">${content}</div>`));
    }

    const userId = getUserId(user.email);
    const clientIp = (req.headers['x-forwarded-for'] as string)?.split(',')[0].trim() || req.ip || req.socket.remoteAddress;
    const userAgent = req.headers['user-agent'];
    const referer = req.headers['referer'];

    phClient.identify({
      distinctId: userId,
      properties: {
        role: user.role,
        access_requested: user.access_requested,
        ...(shouldTrackPlainEmail() ? { email: user.email.toLowerCase().trim(), $set: { email: user.email.toLowerCase().trim() } } : {})
      }
    });

    phClient.capture({
      distinctId: userId,
      event: 'protected_resource_accessed',
      properties: {
        path: req.originalUrl,
        role: user.role,
        $user_agent: userAgent,
        $ip: clientIp,
        referer: referer,
        ...(shouldTrackPlainEmail() ? { email: user.email.toLowerCase().trim() } : {})
      }
    });
  }

  next();
});

const baseUrl = process.env.BASE_URL || `http://localhost:${port}`;
passport.use(new GoogleStrategy({
    clientID: process.env.GOOGLE_CLIENT_ID || '',
    clientSecret: process.env.GOOGLE_CLIENT_SECRET || '',
    // Relative: resolved per request from the Host / X-Forwarded-* headers (proxy: true), so the same
    // build works on localhost, management.koeni.dev, … Each host must be an authorized redirect URI in Google Cloud.
    callbackURL: process.env.OAUTH_CALLBACK_URL || "/auth/google/callback",
    proxy: true
  },
  async (accessToken, refreshToken, profile, done) => {
    const email = profile.emails?.[0].value;
    if (!email) return done(null, false);
    const name = profile.displayName || (profile.name ? `${profile.name.givenName} ${profile.name.familyName}`.trim() : null);
    try {
      // Upsert user: keep everyone logged in!
      const result = await pool.query(
        "INSERT INTO users (email, name) VALUES ($1, $2) ON CONFLICT (email) DO UPDATE SET name = EXCLUDED.name RETURNING *",
        [email, name]
      );
      return done(null, result.rows[0]);
    } catch (err) { return done(err); }
  }
));

passport.serializeUser((user: any, done) => done(null, user.email));
passport.deserializeUser(async (email: string, done) => {
  try {
    const result = await pool.query('SELECT * FROM users WHERE email = $1', [email]);
    done(null, result.rows[0]);
  } catch (err) {
    done(err);
  }
});

function getProtectedRoutes() {
  try {
    if (!fs.existsSync(configPath)) return [];
    const content = fs.readFileSync(configPath, 'utf-8');
    const arrayMatch = content.match(/protectedRoutes:\s*\[([\s\S]*?)\]/);
    if (arrayMatch && arrayMatch[1]) {
      const items = arrayMatch[1].match(/(['"])(?:(?=(\\?))\2.)*?\1/g);
      return items ? items.map(s => s.slice(1, -1)) : [];
    }
  } catch (err) { console.error('Config load error:', err); }
  return [];
}

// Layout helper for styled pages
function renderPage(title: string, content: string) {
  return `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${title} | Flo's Notes</title>
  <link rel="stylesheet" href="/index.css">
  <style>
    :root {
      --font-body: "Source Sans Pro", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
      --font-header: "Schibsted Grotesk", sans-serif;
    }
    body { 
      font-family: var(--font-body); 
      background-color: var(--light); 
      color: var(--dark); 
      padding: 2rem; 
      max-width: 900px; 
      margin: 0 auto;
      line-height: 1.6;
    }
    h1, h2, h3 { font-family: var(--font-header); color: var(--secondary); margin-bottom: 1rem; }
    h1 { font-size: 2.2rem; }
    h2 { font-size: 1.5rem; margin-top: 2rem; border-bottom: 1px solid var(--lightgray); padding-bottom: 0.5rem; }
    
    a { color: var(--tertiary); text-decoration: none; border-bottom: 1px solid transparent; transition: border-color 0.2s; }
    a:hover { border-color: var(--tertiary); }
    
    .card { 
      border: 1px solid var(--lightgray); 
      padding: 2rem; 
      border-radius: 12px; 
      background: var(--light); 
      box-shadow: 0 4px 20px rgba(0,0,0,0.03);
      margin-top: 1.5rem;
    }
    
    .button-group { display: flex; gap: 0.5rem; flex-wrap: wrap; }
    
    button, .button { 
      background: var(--secondary); 
      color: var(--light);
      border: none; 
      padding: 0.6rem 1.2rem; 
      border-radius: 6px; 
      font-family: var(--font-header); 
      font-weight: 700;
      font-size: 0.9rem;
      cursor: pointer;
      display: inline-block;
      transition: transform 0.1s, opacity 0.2s;
      margin-top: 0.5rem;
    }
    button:hover, .button:hover { opacity: 0.9; transform: translateY(-1px); color: var(--light); }
    button:active { transform: translateY(0); }
    button:disabled { background: var(--gray); cursor: not-allowed; }
    
    .button-secondary { background: var(--lightgray); color: var(--darkgray); }
    .button-approve { background: #28a745; }
    .button-decline { background: #dc3545; }
    
    table { width: 100%; border-collapse: collapse; margin-top: 1rem; font-size: 0.9rem; }
    th, td { border-bottom: 1px solid var(--lightgray); padding: 1rem; text-align: left; vertical-align: middle; }
    th { color: var(--gray); font-weight: 600; text-transform: uppercase; letter-spacing: 0.05em; font-size: 0.8rem; }
    
    .status-badge {
      display: inline-block;
      padding: 0.25rem 0.75rem;
      border-radius: 20px;
      font-size: 0.7rem;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.03em;
    }
    .status-requested { background: #fff3cd; color: #856404; border: 1px solid #ffeeba; }
    .status-approved { background: #d4edda; color: #155724; border: 1px solid #c3e6cb; }
    .status-admin { background: #cce5ff; color: #004085; border: 1px solid #b8daff; }
    .status-user { background: var(--lightgray); color: var(--darkgray); }
    .status-blocked { background: #f8d7da; color: #721c24; border: 1px solid #f5c6cb; }
    .role-select {
      appearance: none;
      -webkit-appearance: none;
      padding: 0.28rem 1.4rem 0.28rem 0.75rem;
      border-radius: 20px;
      font-size: 0.72rem;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.03em;
      cursor: pointer;
      background-image: linear-gradient(45deg, transparent 50%, currentColor 50%), linear-gradient(135deg, currentColor 50%, transparent 50%);
      background-position: calc(100% - 11px) 50%, calc(100% - 7px) 50%;
      background-size: 4px 4px, 4px 4px;
      background-repeat: no-repeat;
    }
    .batch-bar {
      display: none;
      align-items: center;
      justify-content: space-between;
      gap: 1rem;
      padding: 0.85rem 1.2rem;
      margin-bottom: 1.5rem;
      border: 1px solid var(--lightgray);
      border-radius: 10px;
      background: var(--light);
      box-shadow: 0 4px 16px rgba(0,0,0,0.06);
      position: sticky;
      top: 1rem;
      z-index: 10;
    }
    .batch-bar-count {
      font-weight: 600;
      font-size: 0.9rem;
      color: var(--dark);
    }
    .alert-banner {
      padding: 0.85rem 1.1rem;
      border-radius: 8px;
      margin-bottom: 1.5rem;
      font-size: 0.9rem;
      font-weight: 500;
    }
    .alert-success { background: #d4edda; color: #155724; border: 1px solid #c3e6cb; }
    .alert-error { background: #f8d7da; color: #721c24; border: 1px solid #f5c6cb; }

    .nav { margin-bottom: 3rem; display: flex; gap: 1.5rem; align-items: center; border-bottom: 1px solid var(--lightgray); padding-bottom: 1rem; }
    .nav-spacer { flex-grow: 1; }
    .nav a { font-family: var(--font-header); font-weight: 600; color: var(--darkgray); font-size: 0.95rem; }
    .nav a:hover { color: var(--secondary); }
    
    .stats-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 1.5rem; margin-bottom: 2rem; }
    .stat-card { padding: 1.5rem; border-radius: 12px; border: 1px solid var(--lightgray); text-align: center; }
    .stat-value { font-size: 2rem; font-weight: 700; color: var(--secondary); font-family: var(--font-header); }
    .stat-label { font-size: 0.8rem; color: var(--gray); text-transform: uppercase; letter-spacing: 0.1em; }
    
    select { padding: 0.5rem; border-radius: 6px; border: 1px solid var(--lightgray); font-family: var(--font-body); color: var(--dark); background: var(--light); }
    
    .empty-state { text-align: center; padding: 3rem; color: var(--gray); font-style: italic; }
  </style>
</head>
<body>
  <div class="nav">
    <a href="/" style="font-size: 1.2rem; color: var(--secondary); border: none;">Flo's Notes</a>
    <div class="nav-spacer"></div>
    <a href="/admin">Dashboard</a>
    <a href="/admin/chat">Chat</a>
    <a href="/logout">Logout</a>
  </div>
  ${content}
</body>
</html>
  `;
}

/**
 * The OAuth redirect_uri for this request, computed identically in the authorize and the
 * token step. Known public hosts always use https (we don't depend on the proxy's
 * X-Forwarded-Proto); localhost uses the request protocol; unknown hosts fall back to BASE_URL.
 * Every host used here must be listed as an authorized redirect URI in Google Cloud.
 */
function oauthCallbackUrl(req: express.Request): string {
  if (process.env.OAUTH_CALLBACK_URL) return process.env.OAUTH_CALLBACK_URL;
  const host = ((req.get('x-forwarded-host') || req.get('host') || '').split(',')[0].trim()).toLowerCase();
  const publicHosts = (process.env.OAUTH_PUBLIC_HOSTS || 'management.koeni.dev,mim.koeni.dev')
    .split(',').map(h => h.trim().toLowerCase()).filter(Boolean);
  if (publicHosts.includes(host)) return `https://${host}/auth/google/callback`;
  if (/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host)) return `${req.protocol}://${host}/auth/google/callback`;
  return `${baseUrl.replace(/\/+$/, '')}/auth/google/callback`;
}

app.get('/auth/google', (req, res, next) => {
  let returnTo = (req.session as any).returnTo || req.header('Referer') || '/';
  
  // Determine current origin for validation
  const currentProtocol = req.protocol;
  const currentHost = req.get('host');
  const currentOrigin = `${currentProtocol}://${currentHost}`;

  // Ensure returnTo is a relative path or on our domain to prevent open redirects
  try {
    const url = new URL(returnTo, currentOrigin);
    if (url.origin === currentOrigin) {
      returnTo = url.pathname + url.search + url.hash;
    } else {
      console.log(`[Auth] returnTo origin mismatch: ${url.origin} vs ${currentOrigin}`);
      returnTo = '/';
    }
  } catch (e) {
    console.error('[Auth] Error parsing returnTo:', e);
    returnTo = '/';
  }

  console.log(`[Auth] /auth/google - Referer: ${req.header('Referer')}, Final returnTo: ${returnTo}`);
  
  const callbackURL = oauthCallbackUrl(req);
  console.log(`[Auth] /auth/google - redirect_uri: ${callbackURL}`);
  passport.authenticate('google', {
    scope: ['profile', 'email'],
    state: Buffer.from(JSON.stringify({ returnTo })).toString('base64'),
    callbackURL,
  } as any)(req, res, next);
});

app.get('/auth/google/callback', (req, res, next) => {
  let stateReturnTo = '/';
  try {
    if (req.query.state) {
      const state = JSON.parse(Buffer.from(req.query.state as string, 'base64').toString());
      stateReturnTo = state.returnTo;
    }
  } catch (e) {
    console.error('[Auth] Error parsing state:', e);
  }

    const callbackURL = oauthCallbackUrl(req);
    passport.authenticate('google', { failureRedirect: '/unauthorized', callbackURL } as any, (err: any, user: any, info: any) => {
    if (err) {
      // Google's real reason (e.g. redirect_uri_mismatch, invalid_grant, invalid_client) is in err.code.
      console.error(`[Auth] OAuth callback failed: ${err.name} code=${err.code ?? '-'} status=${err.status ?? '-'} redirect_uri=${callbackURL} msg=${err.message}`);
      return res.redirect('/unauthorized');
    }
    if (!user) return res.redirect('/unauthorized');
    
    req.logIn(user, (err) => {
      if (err) return next(err);
      
      const userId = getUserId(user.email);
      phClient.identify({
        distinctId: userId,
        properties: {
          role: user.role,
          access_requested: user.access_requested,
          ...(shouldTrackPlainEmail() ? { email: user.email.toLowerCase().trim(), $set: { email: user.email.toLowerCase().trim() } } : {})
        }
      });

      // Alias anonymous PostHog cookie ID to identified user ID if available
      const cookies = req.headers.cookie;
      if (cookies && cookies.includes('ph_')) {
        try {
          const match = cookies.match(/ph_[^_]+_posthog=([^;]+)/);
          if (match) {
            const phData = JSON.parse(decodeURIComponent(match[1]));
            if (phData.distinct_id && phData.distinct_id !== userId) {
              phClient.alias({
                distinctId: userId,
                alias: phData.distinct_id
              });
            }
          }
        } catch (e) {
          console.error('[Auth] Failed to parse PostHog cookie for alias:', e);
        }
      }

      const returnTo = stateReturnTo || (req.session as any).returnTo || '/';
      console.log(`[Auth] Callback success. stateReturnTo: ${stateReturnTo}, sessionReturnTo: ${(req.session as any).returnTo}. Redirecting to: ${returnTo}`);
      
      delete (req.session as any).returnTo;
      req.session.save((err) => {
        if (err) console.error('[Auth] Session save error in callback:', err);
        res.redirect(returnTo);
      });
    });
  })(req, res, next);
});

app.get('/unauthorized', (req, res) => {
  res.status(401).send(renderPage('Unauthorized', '<div class="card"><h1>Unauthorized</h1><p>Authentication failed. Please try again.</p><a href="/auth/google" class="button">Try Again</a></div>'));
});

app.get('/logout', (req, res, next) => {
  req.logout((err) => {
    if (err) return next(err);
    res.redirect('/');
  });
});

app.post('/request-access', async (req, res) => {
  if (req.isAuthenticated()) {
    const user = req.user as any;
    if (!user.access_requested) {
      await pool.query('UPDATE users SET access_requested = true WHERE email = $1', [user.email]);
      user.access_requested = true;
      
      phClient.capture({
        distinctId: getUserId(user.email),
        event: 'access_requested',
        properties: {
          role: user.role,
          automatic: false,
          ...(shouldTrackPlainEmail() ? { email: user.email.toLowerCase().trim() } : {})
        }
      });

      await notifyAdminOfAccessRequest();
    }
  }
  res.redirect(req.header('Referer') || '/');
});

// Admin routes
app.get('/admin', async (req, res) => {
  if (!req.isAuthenticated()) {
    (req.session as any).returnTo = req.originalUrl;
    return req.session.save((err) => {
      if (err) console.error('[Auth] Session save error in admin redirect:', err);
      res.redirect('/auth/google');
    });
  }

  if ((req.user as any).role !== 'admin') {
    return res.status(403).send(renderPage('Access Denied', '<h1>Admin Access Required</h1><p>You do not have permission to view this page.</p>'));
  }

  const result = await pool.query('SELECT * FROM users ORDER BY created_at DESC');
  const users = result.rows;

  const totalUsers = users.length;
  const approvedUsers = users.filter(u => u.role === 'approved' || u.role === 'admin').length;
  const pendingRequests = users.filter(u => u.access_requested).length;

  const requests = users.filter(u => u.access_requested);
  const otherUsers = users.filter(u => !u.access_requested);

  const renderUserRow = (u: any, showRequestActions = false) => `
    <tr>
      <td style="width: 36px;">
        <input type="checkbox" class="user-select-cb" value="${u.email}" onchange="updateBatchBar()" aria-label="Select ${u.email}">
      </td>
      <td>${u.name || '—'}</td>
      <td style="font-weight: 500;">${u.email}</td>
      <td>
        <div class="button-group" style="align-items: center;">
          <form action="/admin/users/update" method="POST" style="display:inline;">
            <input type="hidden" name="email" value="${u.email}">
            <select name="role" onchange="this.form.submit()" class="role-select status-${u.role}">
              <option value="user" ${u.role === 'user' ? 'selected' : ''}>User</option>
              <option value="approved" ${u.role === 'approved' ? 'selected' : ''}>Approved</option>
              <option value="admin" ${u.role === 'admin' ? 'selected' : ''}>Admin</option>
              <option value="blocked" ${u.role === 'blocked' ? 'selected' : ''}>Blocked</option>
            </select>
          </form>
          ${u.access_requested ? '<span class="status-badge status-requested">Pending</span>' : ''}
        </div>
      </td>
      ${showRequestActions ? `
        <td>
          <div class="button-group" style="align-items: center;">
            ${u.access_requested ? `
              <form action="/admin/users/approve" method="POST" style="display:inline;">
                <input type="hidden" name="email" value="${u.email}">
                <button type="submit" class="button-approve" style="margin-top: 0;">Approve</button>
              </form>
              <form action="/admin/users/decline" method="POST" style="display:inline;">
                <input type="hidden" name="email" value="${u.email}">
                <button type="submit" class="button-decline" style="margin-top: 0;">Decline</button>
              </form>
            ` : ''}
          </div>
        </td>
      ` : ''}
    </tr>
  `;

  const requestSection = requests.length > 0 ? `
    <h2>Access Requests</h2>
    <div class="card" style="border-left: 4px solid #ffc107;">
      <table>
        <thead>
          <tr>
            <th style="width: 36px;"><input type="checkbox" onchange="toggleTableSelect(this)" aria-label="Select all requests"></th>
            <th>Name</th>
            <th>Email</th>
            <th>Role</th>
            <th>Actions</th>
          </tr>
        </thead>
        <tbody>
          ${requests.map(u => renderUserRow(u, true)).join('')}
        </tbody>
      </table>
    </div>
  ` : '';

  const userListSection = `
    <h2>All Users</h2>
    <div class="card">
      ${otherUsers.length > 0 ? `
        <table>
          <thead>
            <tr>
              <th style="width: 36px;"><input type="checkbox" onchange="toggleTableSelect(this)" aria-label="Select all users"></th>
              <th>Name</th>
              <th>Email</th>
              <th>Role</th>
            </tr>
          </thead>
          <tbody>
            ${otherUsers.map(u => renderUserRow(u, false)).join('')}
          </tbody>
        </table>
      ` : '<div class="empty-state">No other users found.</div>'}
    </div>
  `;

  const emailSentTo = typeof req.query.emailSent === 'string' ? req.query.emailSent : '';
  const emailSentCount = typeof req.query.emailSentCount === 'string' ? parseInt(req.query.emailSentCount, 10) : 0;
  const emailError = req.query.emailError === '1';
  const statusBanner = emailSentTo
    ? `<div class="alert-banner alert-success">Access granted email sent to <strong>${emailSentTo.replace(/</g, '&lt;')}</strong>.</div>`
    : emailSentCount > 0
      ? `<div class="alert-banner alert-success">Access granted email sent to <strong>${emailSentCount}</strong> ${emailSentCount === 1 ? 'user' : 'users'}.</div>`
      : emailError
        ? `<div class="alert-banner alert-error">Failed to send access granted email. Check server logs.</div>`
        : '';

  res.send(renderPage('Admin Dashboard', `
    <h1>Admin Dashboard</h1>
    ${statusBanner}
    
    <div class="stats-grid">
      <div class="stat-card">
        <div class="stat-value">${totalUsers}</div>
        <div class="stat-label">Total Users</div>
      </div>
      <div class="stat-card">
        <div class="stat-value">${approvedUsers}</div>
        <div class="stat-label">Approved</div>
      </div>
      <div class="stat-card">
        <div class="stat-value">${pendingRequests}</div>
        <div class="stat-label">Pending Requests</div>
      </div>
    </div>

    <div id="batch-email-bar" class="batch-bar">
      <span id="batch-count" class="batch-bar-count">0 users selected</span>
      <form id="batch-email-form" action="/admin/users/send-access-email" method="POST" style="margin:0;">
        <input type="hidden" name="emails" id="batch-emails-input" value="">
        <button type="submit" style="margin-top:0;">Send Access Granted Email</button>
      </form>
    </div>

    ${requestSection}
    ${userListSection}

    <script>
      function updateBatchBar() {
        const checked = Array.from(document.querySelectorAll('.user-select-cb:checked'));
        const bar = document.getElementById('batch-email-bar');
        const countEl = document.getElementById('batch-count');
        const inputEl = document.getElementById('batch-emails-input');
        if (checked.length > 0) {
          bar.style.display = 'flex';
          countEl.textContent = checked.length + (checked.length === 1 ? ' user selected' : ' users selected');
          inputEl.value = JSON.stringify(checked.map(cb => cb.value));
        } else {
          bar.style.display = 'none';
          inputEl.value = '';
        }
      }

      function toggleTableSelect(master) {
        const table = master.closest('table');
        if (!table) return;
        table.querySelectorAll('.user-select-cb').forEach(cb => {
          cb.checked = master.checked;
        });
        updateBatchBar();
      }
    </script>
  `));
});

async function grantAccessAndNotify(email: string) {
  const existing = await pool.query(
    'SELECT role, name, access_granted_email_sent FROM users WHERE email = $1',
    [email]
  );
  const prevUser = existing.rows[0];
  await pool.query("UPDATE users SET role = 'approved', access_requested = false WHERE email = $1", [email]);
  if (
    prevUser &&
    prevUser.role !== 'approved' &&
    prevUser.role !== 'admin' &&
    !prevUser.access_granted_email_sent
  ) {
    const { promoCode, hasAllAccessPass } = await createPreppedPromoCode(email);
    const sent = await sendAccessGrantedEmail({
      to: email,
      name: prevUser.name,
      promoCode,
      includePromo: !hasAllAccessPass,
    });
    if (sent) {
      await pool.query('UPDATE users SET access_granted_email_sent = true WHERE email = $1', [email]);
    }
  }
}

// CSRF: every state-changing admin request must come from our own origin.
const adminAllowedOrigin = new URL(baseUrl).origin;
app.use('/admin', (req, res, next) => {
  if (req.method === 'POST' && !isSameOrigin(req, adminAllowedOrigin)) {
    return res.status(403).send('Cross-origin request blocked.');
  }
  next();
});

app.post('/admin/users/update', async (req, res) => {
  if (!req.isAuthenticated() || (req.user as any).role !== 'admin') return res.sendStatus(403);
  const { email, role } = req.body;
  if (!['user', 'approved', 'admin', 'blocked'].includes(role)) return res.status(400).send('Invalid role');
  if (role === 'approved') {
    await grantAccessAndNotify(email);
  } else {
    await pool.query('UPDATE users SET role = $1 WHERE email = $2', [role, email]);
  }
  res.redirect('/admin');
});

app.post('/admin/users/approve', async (req, res) => {
  if (!req.isAuthenticated() || (req.user as any).role !== 'admin') return res.sendStatus(403);
  const { email } = req.body;
  await grantAccessAndNotify(email);
  res.redirect('/admin');
});

app.post('/admin/users/send-access-email', async (req, res) => {
  if (!req.isAuthenticated() || (req.user as any).role !== 'admin') return res.sendStatus(403);
  let targetEmails: string[] = [];
  if (typeof req.body.emails === 'string' && req.body.emails.trim()) {
    try {
      const parsed = JSON.parse(req.body.emails);
      if (Array.isArray(parsed)) {
        targetEmails = parsed.filter((e): e is string => typeof e === 'string' && e.trim().length > 0);
      }
    } catch {
      targetEmails = req.body.emails.split(',').map((e: string) => e.trim()).filter(Boolean);
    }
  } else if (typeof req.body.email === 'string' && req.body.email.trim()) {
    targetEmails = [req.body.email.trim()];
  }

  if (targetEmails.length === 0) {
    return res.redirect('/admin');
  }

  const usersResult = await pool.query('SELECT email, name FROM users WHERE email = ANY($1::text[])', [targetEmails]);
  let sentCount = 0;
  for (const user of usersResult.rows) {
    const { promoCode, hasAllAccessPass } = await createPreppedPromoCode(user.email);
    const sent = await sendAccessGrantedEmail({
      to: user.email,
      name: user.name,
      promoCode,
      includePromo: !hasAllAccessPass,
    });
    if (sent) {
      await pool.query('UPDATE users SET access_granted_email_sent = true WHERE email = $1', [user.email]);
      sentCount += 1;
    }
  }

  if (sentCount === 0) {
    return res.redirect('/admin?emailError=1');
  }
  if (sentCount === 1 && targetEmails.length === 1) {
    return res.redirect(`/admin?emailSent=${encodeURIComponent(usersResult.rows[0].email)}`);
  }
  res.redirect(`/admin?emailSentCount=${sentCount}`);
});

app.post('/admin/users/decline', async (req, res) => {
  if (!req.isAuthenticated() || (req.user as any).role !== 'admin') return res.sendStatus(403);
  const { email } = req.body;
  await pool.query('UPDATE users SET access_requested = false WHERE email = $1', [email]);
  res.redirect('/admin');
});

let secureCalloutManifest: Record<string, { emails: string[]; html: string }> = {};

function loadSecureCallouts() {
  try {
    const manifestPath = path.join(publicDir, '.secure-callouts.json');
    if (fs.existsSync(manifestPath)) {
      secureCalloutManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
    }
  } catch (err) {
    console.error('[Auth] Error loading secure callouts manifest:', err);
  }
}

app.get('/api/secure-callouts/:id', (req, res) => {
  loadSecureCallouts();

  const callout = secureCalloutManifest[req.params.id];
  if (!callout) {
    return res.status(404).send('Not Found');
  }

  if (!req.isAuthenticated()) {
    return res.status(401).send('Unauthorized');
  }

  const userEmail = (req.user as any)?.email?.toLowerCase();
  const allowed = callout.emails.map(e => e.toLowerCase());

  if (!userEmail || !allowed.includes(userEmail)) {
    return res.status(403).send('Forbidden');
  }

  res.type('html').send(callout.html);
});

app.get('/api/me', (req, res) => {
  if (req.isAuthenticated()) {
    const user = req.user as any;
    res.json({
      loggedIn: true,
      userId: getUserId(user.email),
      role: user.role,
      ...(shouldTrackPlainEmail() ? { email: user.email.toLowerCase().trim() } : {})
    });
  } else {
    res.json({ loggedIn: false });
  }
});

// --- Notes chat + private MCP server ---------------------------------------
const chatStore = new ChatStore(path.resolve(publicDir, '..', 'chat-index.json'), pool);
const mcpEnabled = process.env.MCP_ENABLED === 'true';
registerChatRoutes(app, { pool, store: chatStore, phClient, baseUrl });
registerChatAdmin(app, { pool, renderPage, baseUrl, mcpEnabled });
registerAgentApi(app, { pool, grantAccess: grantAccessAndNotify });
registerMcp(app, { pool, getStore: () => chatStore, baseUrl, enabled: mcpEnabled });

app.use(express.static(publicDir, { extensions: ['html'], index: 'index.html' }));

app.get('*', (req, res) => {
  const decodedPath = decodeURIComponent(req.path.split('?')[0]);
  const possible = [
    path.join(publicDir, decodedPath),
    path.join(publicDir, decodedPath + '.html'),
    path.join(publicDir, decodedPath, 'index.html')
  ];
  
  for (const p of possible) {
    // Containment: never serve anything outside the output dir (path traversal).
    const resolved = path.resolve(p);
    if (!resolved.startsWith(publicDir + path.sep)) continue;
    if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) return res.sendFile(resolved);
  }

  // Serve the Quartz 404 page with HTTP 404 status (avoid soft-404s for crawlers)
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  const notFoundFile = path.join(publicDir, '404.html');
  if (fs.existsSync(notFoundFile)) {
    return res.status(404).sendFile(notFoundFile);
  }
  
  res.status(404).send(renderPage('404 Not Found', '<div class="card"><h1>404 Not Found</h1><p>The requested file could not be found. It might still be building or was moved.</p></div>'));
});

// Express 4 doesn't catch rejected promises from async handlers; never let one crash the server.
process.on('unhandledRejection', (reason) => {
  console.error('[Server] Unhandled rejection:', reason instanceof Error ? reason.message : reason);
});

app.listen(port, () => {
  console.log(`Auth Server listening on port ${port}`);
  if (process.env.SKIP_STARTUP_BUILD === 'true') return;
  console.log('Starting background Quartz build...');
  const child = exec('npx quartz build');
  child.stdout?.on('data', data => console.log(`[Build] ${data.trim()}`));
  child.stderr?.on('data', data => console.error(`[Build-Error] ${data.trim()}`));
  child.on('close', code => console.log(`[Build] Finished with code ${code}`));
});
