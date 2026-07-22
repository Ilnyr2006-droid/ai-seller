import Database from "better-sqlite3";
import path from "path";
import { fileURLToPath } from "url";
import fs from "fs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const dataDir = path.resolve(__dirname, "../data");

if (!fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
}

const dbPath = path.join(dataDir, "app.db");
const db = new Database(dbPath);

// Enable WAL mode for performance and better concurrency
db.pragma('journal_mode = WAL');

// Initialize schema
db.exec(`
  CREATE TABLE IF NOT EXISTS chat_memory (
    chat_id TEXT PRIMARY KEY,
    updated_at TEXT,
    last_customer_message_at TEXT,
    last_follow_up_at TEXT,
    summary TEXT,
    messages TEXT
  );

  CREATE TABLE IF NOT EXISTS order_sessions (
    chat_id TEXT PRIMARY KEY,
    updated_at TEXT,
    data TEXT
  );

  CREATE TABLE IF NOT EXISTS leads (
    id TEXT PRIMARY KEY,
    created_at TEXT,
    name TEXT,
    phone TEXT,
    contact TEXT,
    interest TEXT,
    notes TEXT,
    transcript TEXT,
    source TEXT,
    data TEXT
  );

  CREATE TABLE IF NOT EXISTS telegram_relay_config (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    manager_group_chat_id TEXT
  );

  CREATE TABLE IF NOT EXISTS telegram_relay_threads (
    lead_id TEXT PRIMARY KEY,
    updated_at TEXT,
    data TEXT
  );

  CREATE TABLE IF NOT EXISTS telegram_relay_group_index (
    chat_id TEXT,
    message_id TEXT,
    lead_id TEXT,
    PRIMARY KEY (chat_id, message_id)
  );

  CREATE TABLE IF NOT EXISTS telegram_relay_client_index (
    client_chat_id TEXT PRIMARY KEY,
    lead_id TEXT
  );

  CREATE TABLE IF NOT EXISTS chat_carts (
    chat_id TEXT PRIMARY KEY,
    updated_at TEXT,
    data TEXT
  );

  CREATE TABLE IF NOT EXISTS chat_order_history (
    id TEXT PRIMARY KEY,
    chat_id TEXT,
    lead_id TEXT,
    created_at TEXT,
    data TEXT
  );

  CREATE TABLE IF NOT EXISTS lead_delivery_status (
    lead_id TEXT PRIMARY KEY,
    created_at TEXT,
    updated_at TEXT,
    sheet_status TEXT,
    sheet_error TEXT,
    sheet_attempts INTEGER DEFAULT 0,
    telegram_status TEXT,
    telegram_error TEXT,
    telegram_attempts INTEGER DEFAULT 0,
    data TEXT
  );

  CREATE TABLE IF NOT EXISTS message_classification_events (
    id TEXT PRIMARY KEY,
    created_at TEXT,
    chat_id TEXT,
    message_text TEXT,
    classifier TEXT,
    intent TEXT,
    confidence REAL,
    action_taken TEXT,
    reason TEXT,
    data TEXT
  );

  CREATE TABLE IF NOT EXISTS intent_classification_log (
    id TEXT PRIMARY KEY,
    created_at TEXT,
    chat_id TEXT,
    user_text TEXT,
    has_order_session INTEGER,
    intent TEXT,
    confidence REAL,
    next_action TEXT,
    entities TEXT,
    reason TEXT,
    action_taken TEXT,
    data TEXT
  );
`);

ensureColumn("chat_memory", "last_customer_message_at", "TEXT");
ensureColumn("chat_memory", "last_follow_up_at", "TEXT");
ensureColumn("chat_memory", "summary", "TEXT");

function ensureColumn(tableName: string, columnName: string, definition: string): void {
  const columns = db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name?: string }>;
  const hasColumn = columns.some((column) => String(column?.name || "").trim() === columnName);

  if (!hasColumn) {
    db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${definition}`);
  }
}

export default db;
