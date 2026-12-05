import 'dotenv/config';
import express, { json } from 'express';
import TelegramBot from 'node-telegram-bot-api';
import { Client } from '@notionhq/client';

const app = express();
app.use(json());

// Initialize clients
const bot = new TelegramBot(process.env.TELEGRAM_BOT_TOKEN);


// Available categories in each Notion database
const AVAILABLE_CATEGORIES = [
  'Transportation', 'Phone Bills', 'Present', 'Electric Bill',
  'Medical', 'Utilities', 'Kitchen ware', 'Electronic', 'Trip',
  'Entertainment', 'House Rent', 'Tax', 'Home', 'Clothing',
  'Beauty', 'Foods', 'Groceries', 'Education', 'Internet', 'Investment', 'Subscriptions', 'Sports'
];

// ---------- Currencies ----------
//
// Each currency defines how amounts are typed and shown.
//   prefix   - regex for the optional symbol typed before the amount
//   amount   - regex for the number itself (one capture group is added around it)
//   toNumber - converts the typed amount text to a number
//   locale / fractionDigits - how amounts are displayed in replies
const CURRENCIES = {
  // Singapore dollar: dot is the decimal point -> "Meals$5", "Meals 5.50"
  SGD: {
    prefix: '\\$',
    amount: '\\d+(?:\\.\\d+)?',
    toNumber: (s) => parseFloat(s),
    locale: 'en-SG',
    fractionDigits: 2,
    examples: 'Meals$5 · Meals$5 24 · Meals$5 24/11 · Meals$5 24/11/2025'
  },
  // Indonesian rupiah: dot is the thousands separator, "k" = thousand
  //   "Makan 50000", "Makan 50.000", "Makan 50k", "Makan Rp50.000", "Makan Rp 50k"
  IDR: {
    prefix: 'Rp\\.?\\s*',
    amount: '(?:\\d{1,3}(?:\\.\\d{3})+|\\d+)k?',
    toNumber: (s) => {
      const thousands = /k$/i.test(s);
      const n = parseInt(s.replace(/k$/i, '').replace(/\./g, ''), 10);
      return thousands ? n * 1000 : n;
    },
    locale: 'id-ID',
    fractionDigits: 0,
    examples: 'Makan 50.000 · Makan 50k 24 · Makan Rp50000 24/11 · Makan 50.000 24/11/2025'
  }
};

function formatMoney(amount, currency) {
  const c = CURRENCIES[currency];
  return new Intl.NumberFormat(c.locale, {
    style: 'currency',
    currency,
    minimumFractionDigits: c.fractionDigits,
    maximumFractionDigits: c.fractionDigits
  }).format(amount);
}

// ---------- Users ----------
//
// Each Telegram user logs to their own Notion database (same columns in each).
// Configured with the USERS env var, a JSON array (one line on Render):
//   [
//     { "telegramId": 111, "notionToken": "ntn_...", "databaseId": "...", "timezone": "Asia/Singapore", "currency": "SGD" },
//     { "telegramId": 222, "notionToken": "ntn_...", "databaseId": "...", "timezone": "Asia/Jakarta",   "currency": "IDR" }
//   ]
// To add someone, add an entry and save on Render: the bot restarts with it.

function loadUsers() {
  if (!process.env.USERS) {
    throw new Error('USERS env var is not set. See the comment above loadUsers() for the format.');
  }

  let list;
  try {
    list = JSON.parse(process.env.USERS);
  } catch (error) {
    throw new Error(`USERS env var is not valid JSON: ${error.message}`);
  }
  if (!Array.isArray(list) || list.length === 0) {
    throw new Error('USERS env var must be a non-empty JSON array');
  }

  const users = new Map();
  list.forEach((u, i) => {
    const label = `USERS entry #${i + 1}${u.telegramId ? ` (telegramId ${u.telegramId})` : ''}`;

    for (const field of ['telegramId', 'notionToken', 'databaseId', 'timezone', 'currency']) {
      if (!u[field]) throw new Error(`${label} is missing "${field}"`);
    }
    if (!CURRENCIES[u.currency]) {
      throw new Error(`${label} has unsupported currency "${u.currency}". Supported: ${Object.keys(CURRENCIES).join(', ')}`);
    }
    try {
      new Intl.DateTimeFormat('en', { timeZone: u.timezone });
    } catch {
      throw new Error(`${label} has invalid timezone "${u.timezone}" (use e.g. "Asia/Singapore")`);
    }
    if (users.has(String(u.telegramId))) {
      throw new Error(`${label} is a duplicate telegramId`);
    }

    users.set(String(u.telegramId), {
      telegramId: String(u.telegramId),
      notion: new Client({ auth: u.notionToken }),
      databaseId: u.databaseId,
      dataSourceId: null, // looked up from the database on first use
      timezone: u.timezone,
      currency: u.currency
    });
  });
  return users;
}

const USERS = loadUsers();
console.log(`Loaded ${USERS.size} user(s): ${[...USERS.values()].map(u => `${u.telegramId} (${u.currency}, ${u.timezone})`).join(', ')}`);

// "@username (id)" for logs
function who(from) {
  if (!from) return 'unknown sender';
  const name = from.username ? `@${from.username}` : (from.first_name || 'no name');
  return `${name} (${from.id})`;
}

// Telegram user -> their config, or null if they're not allowed
function getUser(from) {
  if (!from) return null;
  return USERS.get(String(from.id)) || null;
}

// Notion queries need the data source ID; look it up from the database once
async function getDataSourceId(user) {
  if (!user.dataSourceId) {
    const db = await user.notion.databases.retrieve({ database_id: user.databaseId });
    user.dataSourceId = db.data_sources?.[0]?.id;
    if (!user.dataSourceId) throw new Error(`No data source found for database ${user.databaseId}`);
  }
  return user.dataSourceId;
}

// ---------- Dates ----------

// Format date for display (DD/MM/YYYY)
function formatDateDisplay(isoDate) {
  const [year, month, day] = isoDate.split('-');
  return `${day}/${month}/${year}`;
}

// Build YYYY-MM-DD from parts, or null if the date doesn't exist (e.g. 31/02)
function buildISODate(year, month, day) {
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null;
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

// Calendar date of a Unix timestamp (seconds) in the given time zone
function dateInTimeZone(unixSeconds, timeZone) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: 'numeric', day: 'numeric'
  }).formatToParts(new Date(unixSeconds * 1000));
  const get = (type) => parseInt(parts.find(p => p.type === type).value, 10);
  return { year: get('year'), month: get('month'), day: get('day') };
}

// ---------- Parsing ----------

// Parse expense message: "Description Amount [Date]"
//   Meals$5            -> date the message was sent
//   Meals$5 24         -> 24th of the current month and year
//   Meals$5 24/11      -> 24 November, current year
//   Meals$5 24/11/2025 -> 24 November 2025
// The amount format depends on the user's currency (see CURRENCIES).
// "Current" day/month/year come from sentAt (Telegram message timestamp, seconds)
// in the user's time zone.
// Returns { description, amount, date } or { error } or null if the format is wrong.
function parseExpense(text, sentAt, user) {
  if (!text || typeof text !== 'string') return null;

  const c = CURRENCIES[user.currency];
  const pattern = new RegExp(
    `^(.+?)(?:[\\s:]+(?:${c.prefix})?|${c.prefix})(${c.amount})` +
    `(?:\\s+(\\d{1,2})(?:\\/(\\d{1,2})(?:\\/(\\d{4}))?)?)?$`,
    'i'
  );
  const match = text.trim().match(pattern);
  if (!match) return null;

  const description = match[1].trim();
  const amount = c.toNumber(match[2]);
  if (!description || isNaN(amount) || amount <= 0) return null;

  const today = dateInTimeZone(sentAt, user.timezone);
  const day = match[3] ? parseInt(match[3], 10) : today.day;
  const month = match[4] ? parseInt(match[4], 10) : today.month;
  const year = match[5] ? parseInt(match[5], 10) : today.year;

  const date = buildISODate(year, month, day);
  if (!date) {
    return { error: `Invalid date: ${String(day).padStart(2, '0')}/${String(month).padStart(2, '0')}/${year}` };
  }

  return { description, amount, date };
}

// ---------- Notion ----------

// Query Notion for existing entry
async function findExistingEntry(user, description, date) {
  try {
    const response = await user.notion.dataSources.query({
      data_source_id: await getDataSourceId(user),
      filter: {
        and: [
          {
            property: 'Description',
            title: {
              equals: description
            }
          },
          {
            property: 'Date',
            date: {
              equals: date
            }
          }
        ]
      }
    });

    console.log(`[${user.telegramId}] Search results for "${description}" on ${date}:`, response.results.length);

    return response.results.length > 0 ? response.results[0] : null;
  } catch (error) {
    console.error(`[${user.telegramId}] Error querying Notion:`, error);
    return null;
  }
}

// Create new Notion entry
async function createNotionEntry(user, description, category, amount, date) {
  try {
    await user.notion.pages.create({
      parent: { database_id: user.databaseId },
      properties: {
        'Description': {
          title: [{ text: { content: description } }]
        },
        'Category': {
          select: { name: category }
        },
        'Total': {
          number: amount
        },
        'Date': {
          date: { start: date }
        }
      }
    });
    return true;
  } catch (error) {
    console.error(`[${user.telegramId}] Error creating Notion entry:`, error);
    console.error('Error details:', JSON.stringify(error, null, 2));
    return false;
  }
}

// Update existing Notion entry
async function updateNotionEntry(user, pageId, newTotal) {
  try {
    await user.notion.pages.update({
      page_id: pageId,
      properties: {
        'Total': {
          number: newTotal
        }
      }
    });
    return true;
  } catch (error) {
    console.error(`[${user.telegramId}] Error updating Notion entry:`, error);
    return false;
  }
}

// ---------- Category picker ----------
//
// Stateless design: the picker is sent as a *reply* to the user's expense
// message. When a button is tapped, Telegram gives us the picker message,
// which includes the original message in `reply_to_message`. We re-parse
// that text, so nothing has to be kept in memory while the server sleeps.

const CATEGORY_PREFIX = 'cat|';
const CANCEL_DATA = 'cancel';
const BUTTONS_PER_ROW = 3;

function buildCategoryKeyboard() {
  const rows = [];
  for (let i = 0; i < AVAILABLE_CATEGORIES.length; i += BUTTONS_PER_ROW) {
    rows.push(
      AVAILABLE_CATEGORIES.slice(i, i + BUTTONS_PER_ROW).map(name => ({
        text: name,
        callback_data: `${CATEGORY_PREFIX}${name}`
      }))
    );
  }
  rows.push([{ text: '❌ Cancel', callback_data: CANCEL_DATA }]);
  return { inline_keyboard: rows };
}

// Add the amount to an existing Notion entry and build the reply text
async function addToExisting(user, existing, expense) {
  const currentAmount = existing.properties.Total?.number || 0;
  // Round to avoid floating point noise like 0.1 + 0.2 = 0.30000000000000004
  const newTotal = Math.round((currentAmount + expense.amount) * 100) / 100;
  const category = existing.properties.Category?.select?.name;

  const success = await updateNotionEntry(user, existing.id, newTotal);
  if (!success) return '❌ Failed to update Notion. Please try again.';

  return (
    `✅ Updated!\n` +
    `📝 ${expense.description}\n` +
    (category ? `🏷️ ${category}\n` : '') +
    `💰 +${formatMoney(expense.amount, user.currency)} → ${formatMoney(newTotal, user.currency)} total`
  );
}

// ---------- Handlers ----------

async function handleMessage(msg) {
  const chatId = msg.chat.id;

  const user = getUser(msg.from);
  if (!user) {
    console.warn(`Rejected message from unauthorized user ${who(msg.from)}`);
    await bot.sendMessage(chatId, `⛔ You're not authorized to use this bot.\nYour Telegram ID: ${msg.from?.id}`);
    return;
  }

  // Parse the expense
  const expense = parseExpense(msg.text, msg.date, user);

  if (!expense) {
    await bot.sendMessage(chatId, `❌ Invalid format. Use: Description Amount [Date]\nExamples: ${CURRENCIES[user.currency].examples}`);
    return;
  }

  if (expense.error) {
    await bot.sendMessage(chatId, `❌ ${expense.error}`);
    return;
  }

  const { date } = expense;

  console.log('=== NEW MESSAGE ===');
  console.log('From:', who(msg.from));
  console.log('Description:', expense.description);
  console.log('Amount:', expense.amount, user.currency);
  console.log('Date:', date);

  // Same description on the same date already exists -> just add to it, no picker needed
  const existing = await findExistingEntry(user, expense.description, date);
  if (existing) {
    await bot.sendMessage(chatId, await addToExisting(user, existing, expense));
    return;
  }

  // New entry -> ask for a category
  await bot.sendMessage(
    chatId,
    `📝 ${expense.description}\n` +
    `💰 ${formatMoney(expense.amount, user.currency)}\n` +
    `📅 ${formatDateDisplay(date)}\n\n` +
    `Pick a category:`,
    {
      reply_to_message_id: msg.message_id,
      reply_markup: buildCategoryKeyboard()
    }
  );
}

// Guards against a quick double tap logging the same expense twice
const inFlightPickers = new Set();

async function handleCallbackQuery(query) {
  const pickerMsg = query.message;
  if (!pickerMsg) {
    await bot.answerCallbackQuery(query.id);
    return;
  }

  const user = getUser(query.from);
  if (!user) {
    console.warn(`Rejected button tap from unauthorized user ${who(query.from)}`);
    await bot.answerCallbackQuery(query.id, { text: "You're not authorized to use this bot." });
    return;
  }

  // Only the person who sent the expense can pick its category
  const original = pickerMsg.reply_to_message;
  if (original?.from && original.from.id !== query.from.id) {
    await bot.answerCallbackQuery(query.id, { text: "This isn't your expense." });
    return;
  }

  const chatId = pickerMsg.chat.id;
  const messageId = pickerMsg.message_id;
  const key = `${chatId}:${messageId}`;
  const edit = (text) => bot.editMessageText(text, { chat_id: chatId, message_id: messageId });

  if (inFlightPickers.has(key)) {
    await bot.answerCallbackQuery(query.id, { text: 'Already saving…' });
    return;
  }

  if (query.data === CANCEL_DATA) {
    await bot.answerCallbackQuery(query.id, { text: 'Cancelled' });
    await edit('🚫 Cancelled');
    return;
  }

  if (!query.data?.startsWith(CATEGORY_PREFIX)) {
    await bot.answerCallbackQuery(query.id);
    return;
  }

  const category = query.data.slice(CATEGORY_PREFIX.length);
  const expense = original ? parseExpense(original.text, original.date, user) : null;

  if (!expense || expense.error) {
    await bot.answerCallbackQuery(query.id, { text: 'Original message not found' });
    await edit('⌛ Couldn\'t find the original expense message. Please send it again.');
    return;
  }

  inFlightPickers.add(key);
  try {
    await bot.answerCallbackQuery(query.id, { text: `Saving as ${category}…` });
    // Remove the buttons right away so they can't be tapped again
    await edit(`⏳ Saving ${expense.description} as ${category}…`);

    const { date } = expense;

    // Re-check: an entry may have been created since the picker was shown
    const existing = await findExistingEntry(user, expense.description, date);
    if (existing) {
      await edit(await addToExisting(user, existing, expense));
      return;
    }

    const success = await createNotionEntry(user, expense.description, category, expense.amount, date);
    await edit(
      success
        ? `✅ Logged!\n` +
          `📝 ${expense.description}\n` +
          `🏷️ ${category}\n` +
          `💰 ${formatMoney(expense.amount, user.currency)}\n` +
          `📅 ${formatDateDisplay(date)}`
        : '❌ Failed to save to Notion. Please check your database properties match the code.'
    );
  } finally {
    inFlightPickers.delete(key);
  }
}

// Webhook endpoint
app.post('/webhook', (req, res) => {
  const { message, callback_query: callbackQuery } = req.body;

  if (message && message.text) {
    handleMessage(message).catch(err => console.error('Error handling message:', err));
  } else if (callbackQuery) {
    handleCallbackQuery(callbackQuery).catch(err => console.error('Error handling callback:', err));
  }

  res.sendStatus(200);
});

// Health check endpoint
app.get('/', (req, res) => {
  res.send('Expense Tracker Bot is running! 🚀');
});

// Start server
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Server is running on port ${PORT}`);
});
