import pg from 'pg';
import dotenv from 'dotenv';

// Run from root
dotenv.config();

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

const initDb = async () => {
  try {
    // Create users table with roles and access request tracking
    await pool.query(`
      CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY,
        email TEXT UNIQUE NOT NULL,
        name TEXT,
        role TEXT NOT NULL DEFAULT 'user',
        access_requested BOOLEAN NOT NULL DEFAULT false,
        access_granted_email_sent BOOLEAN NOT NULL DEFAULT false,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
    `);
    await pool.query(`
      ALTER TABLE users ADD COLUMN IF NOT EXISTS name TEXT;
    `);
    await pool.query(`
      ALTER TABLE users ADD COLUMN IF NOT EXISTS access_granted_email_sent BOOLEAN NOT NULL DEFAULT false;
    `);
    console.log('Table "users" created/exists with name and access_granted_email_sent columns.');

    await pool.query(`
      CREATE TABLE IF NOT EXISTS "session" (
        "sid" varchar NOT NULL PRIMARY KEY,
        "sess" json NOT NULL,
        "expire" timestamp(6) NOT NULL
      );
      CREATE INDEX IF NOT EXISTS "IDX_session_expire" ON "session" ("expire");
    `);
    console.log('Table "session" created/exists.');

    // --- Notes chat ---------------------------------------------------------
    // Per-user daily question counter. No message content is ever stored.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS chat_usage (
        email TEXT NOT NULL,
        day DATE NOT NULL,
        count INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (email, day)
      );
    `);
    // Global per-day circuit breaker counters (requests + tokens).
    await pool.query(`
      CREATE TABLE IF NOT EXISTS chat_daily (
        day DATE PRIMARY KEY,
        requests INTEGER NOT NULL DEFAULT 0,
        input_tokens BIGINT NOT NULL DEFAULT 0,
        output_tokens BIGINT NOT NULL DEFAULT 0
      );
    `);
    // Migration: per-source global counters ('notes' | 'prepped'). Existing rows become 'notes'.
    // Idempotent and non-destructive: runs on every container start. The primary key becomes (day, source).
    await pool.query(`ALTER TABLE chat_daily ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'notes';`);
    await pool.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_index i
          JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey)
          WHERE i.indrelid = 'chat_daily'::regclass AND i.indisprimary AND a.attname = 'source'
        ) THEN
          ALTER TABLE chat_daily DROP CONSTRAINT IF EXISTS chat_daily_pkey;
          ALTER TABLE chat_daily ADD PRIMARY KEY (day, source);
        END IF;
      END $$;
    `);
    // Embedding cache keyed by chunk text hash, so rebuilds only embed changed chunks.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS chat_embeddings (
        hash TEXT NOT NULL,
        model TEXT NOT NULL,
        embedding REAL[] NOT NULL,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (hash, model)
      );
    `);
    // Feedback about the chat FEATURE (not about individual messages).
    await pool.query(`
      CREATE TABLE IF NOT EXISTS chat_feedback (
        id SERIAL PRIMARY KEY,
        email TEXT NOT NULL,
        rating SMALLINT NOT NULL CHECK (rating BETWEEN 1 AND 5),
        comment TEXT,
        scope TEXT,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
    `);
    // Prepped CTA impression/click counters.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS chat_cta (
        day DATE NOT NULL,
        touchpoint TEXT NOT NULL,
        module TEXT NOT NULL,
        shown INTEGER NOT NULL DEFAULT 0,
        clicked INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (day, touchpoint, module)
      );
    `);
    // Simple key/value settings (e.g. chat_paused kill switch).
    await pool.query(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
    `);
    // --- Ask Flo statistics (additive, idempotent; metadata only, never question/answer text) ---
    // One row per answered question, both sources. `principal` is the first 16 hex chars of sha256 (no raw ids).
    await pool.query(`
      CREATE TABLE IF NOT EXISTS chat_events (
        id BIGSERIAL PRIMARY KEY,
        created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        day DATE NOT NULL DEFAULT ((now() AT TIME ZONE 'Europe/Berlin')::date),
        source TEXT NOT NULL,
        mode TEXT NOT NULL DEFAULT 'chat',
        tier TEXT NOT NULL,
        principal TEXT NOT NULL,
        class_slug TEXT,
        module TEXT,
        question_id UUID,
        turn INTEGER NOT NULL DEFAULT 0,
        outcome TEXT NOT NULL,
        error_code TEXT,
        latency_ms INTEGER NOT NULL DEFAULT 0,
        ttft_ms INTEGER,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd NUMERIC(10,6) NOT NULL DEFAULT 0,
        n_sources INTEGER NOT NULL DEFAULT 0,
        n_images INTEGER NOT NULL DEFAULT 0,
        chosen_correct BOOLEAN
      );
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS chat_events_day_source_idx ON chat_events (day, source);`);
    await pool.query(`CREATE INDEX IF NOT EXISTS chat_events_question_idx ON chat_events (question_id);`);
    await pool.query(`CREATE INDEX IF NOT EXISTS chat_events_class_day_idx ON chat_events (class_slug, day);`);
    // Per-answer thumbs from Prepped users (the only free text stored is the optional comment).
    await pool.query(`
      CREATE TABLE IF NOT EXISTS chat_answer_feedback (
        answer_id BIGINT PRIMARY KEY REFERENCES chat_events(id) ON DELETE CASCADE,
        created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        rating TEXT NOT NULL CHECK (rating IN ('up', 'down')),
        reasons TEXT[] NOT NULL DEFAULT '{}',
        comment TEXT
      );
    `);
    // Rejected requests (limits, invalid token, bad request) are counters, not events.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS chat_rejections (
        day DATE NOT NULL,
        source TEXT NOT NULL,
        code TEXT NOT NULL,
        tier TEXT NOT NULL,
        count INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (day, source, code, tier)
      );
    `);
    // Retention: 400 days (answer feedback goes with its event via ON DELETE CASCADE).
    await pool.query(`DELETE FROM chat_events WHERE created_at < now() - interval '400 days';`);
    await pool.query(`DELETE FROM chat_rejections WHERE day < ((now() AT TIME ZONE 'Europe/Berlin')::date - 400);`);
    // Cached Prepped status so the promo endpoint is hit at most once per user per day.
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS prepped_pass BOOLEAN;`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS prepped_promo_code TEXT;`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS prepped_checked_at TIMESTAMP WITH TIME ZONE;`);

    // --- Private MCP server ---------------------------------------------------
    // Bearer tokens, stored only as sha256 hashes.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS mcp_tokens (
        id SERIAL PRIMARY KEY,
        email TEXT NOT NULL,
        token_hash TEXT UNIQUE NOT NULL,
        label TEXT,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        last_used_at TIMESTAMP WITH TIME ZONE,
        revoked_at TIMESTAMP WITH TIME ZONE
      );
    `);
    console.log('Chat + MCP tables created/exist.');

    // Add initial admin user
    const initialAdmin = process.env.INITIAL_ADMIN_EMAIL;
    if (initialAdmin) {
      await pool.query(
        "INSERT INTO users (email, role) VALUES ($1, 'admin') ON CONFLICT (email) DO UPDATE SET role = 'admin'",
        [initialAdmin]
      );
      console.log(`Ensured initial admin user: ${initialAdmin}`);
    } else {
      console.warn('No INITIAL_ADMIN_EMAIL found in environment variables.');
    }

    // If there's another initial user from env, add them as approved
    if (process.env.INITIAL_ALLOWED_USER && process.env.INITIAL_ALLOWED_USER !== initialAdmin) {
      await pool.query(
        "INSERT INTO users (email, role) VALUES ($1, 'approved') ON CONFLICT (email) DO NOTHING",
        [process.env.INITIAL_ALLOWED_USER]
      );
      console.log(`Added initial allowed user from env: ${process.env.INITIAL_ALLOWED_USER}`);
    }
  } catch (err) {
    console.error('DB Init Error:', err);
  } finally {
    await pool.end();
  }
};

initDb();
