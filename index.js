import 'dotenv/config';
import express, { json } from 'express';
import TelegramBot from 'node-telegram-bot-api';
import { Client } from '@notionhq/client';

const app = express();
app.use(json());

// Initialize clients
const bot = new TelegramBot(process.env.TELEGRAM_BOT_TOKEN);
const notion = new Client({ auth: process.env.NOTION_TOKEN });


// Available categories in your Notion database
const AVAILABLE_CATEGORIES = [
  'Transportation', 'Phone Bills', 'Present', 'Electric Bill',
  'Medical', 'Utilities', 'Kitchen ware', 'Electronic', 'Trip',
  'Entertainment', 'House Rent', 'Tax', 'Home', 'Clothing',
  'Beauty', 'Foods', 'Groceries', 'Education', 'Internet', 'Investment', 'Subscriptions', 'Sports'
];

// Parse various date formats
function parseDate(dateStr) {
  try {
    // Format 1: DD/MM (e.g., "15/03")
    const ddmmMatch = dateStr.match(/^(\d{1,2})\/(\d{1,2})$/);
    if (ddmmMatch) {
      const day = parseInt(ddmmMatch[1]);
      const month = parseInt(ddmmMatch[2]);
      const year = new Date().getFullYear();

      // Validate
      if (day < 1 || day > 31 || month < 1 || month > 12) return null;

      // Format as YYYY-MM-DD
      return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    }

    // Format 2: DD/MM/YYYY (e.g., "15/03/2026")
    const ddmmyyyyMatch = dateStr.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (ddmmyyyyMatch) {
      const day = parseInt(ddmmyyyyMatch[1]);
      const month = parseInt(ddmmyyyyMatch[2]);
      const year = parseInt(ddmmyyyyMatch[3]);

      // Validate
      if (day < 1 || day > 31 || month < 1 || month > 12) return null;

      // Format as YYYY-MM-DD
      return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    }

    // Format 3: YYYY-MM-DD (e.g., "2026-03-15")
    const isoMatch = dateStr.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
    if (isoMatch) {
      const year = parseInt(isoMatch[1]);
      const month = parseInt(isoMatch[2]);
      const day = parseInt(isoMatch[3]);

      // Validate
      if (day < 1 || day > 31 || month < 1 || month > 12) return null;

      return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    }

    return null;
  } catch (error) {
    return null;
  }
}

// Format date for display (DD/MM/YYYY)
function formatDateDisplay(isoDate) {
  const [year, month, day] = isoDate.split('-');
  return `${day}/${month}/${year}`;
}


// Parse expense message
function parseExpense(text) {
  // First, check if text exists and is not empty
  if (!text || typeof text !== 'string') return null;

  // Match patterns: "Description $Amount [Date]"
  // Supports: "Meal 3.5", "Meal $3.5", "Meal $3.5 15/03", "Meal $3.5 15/03/2026"
  const match = text.match(/^(.+?)[\s:]*\$?(\d+\.?\d*)\s*(.*)$/i);

  if (!match) return null;

  const description = match[1] ? match[1].trim() : null;
  const amountStr = match[2] ? match[2].trim() : null;
  const dateStr = match[3] ? match[3].trim() : '';
  
  // Validate description and amount exist
  if (!description || !amountStr) return null;
  
  const amount = parseFloat(amountStr);
  
  // Validate amount is a valid number
  if (isNaN(amount) || amount <= 0) return null;
  
  let date = null;

  if (dateStr) {
    // Try to parse the date
    date = parseDate(dateStr);
    if (!date) {
      return { error: 'Invalid date format. Use: DD/MM or DD/MM/YYYY or YYYY-MM-DD' };
    }
  }


  return {
    description: description,
    amount: amount,
    customDate: date  // null means use today
  };
}

// Query Notion for existing entry
async function findExistingEntry(description, date) {
  try {
    const response = await notion.dataSources.query({
      data_source_id: process.env.DATASOURCE_ID,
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

    console.log(`Search results for "${description}" on ${date}:`, response.results.length);


    return response.results.length > 0 ? response.results[0] : null;
  } catch (error) {
    console.error('Error querying Notion:', error);
    return null;
  }
}

// Create new Notion entry
async function createNotionEntry(description, category, amount, date) {
  try {
    await notion.pages.create({
      parent: { database_id: process.env.NOTION_DATABASE_ID },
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
    console.error('Error creating Notion entry:', error);
    console.error('Error details:', JSON.stringify(error, null, 2));
    return false;
  }
}

// Update existing Notion entry
async function updateNotionEntry(pageId, newTotal) {
  try {
    await notion.pages.update({
      page_id: pageId,
      properties: {
        'Total': {
          number: newTotal
        }
      }
    });
    return true;
  } catch (error) {
    console.error('Error updating Notion entry:', error);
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

// Unix timestamp (seconds) -> YYYY-MM-DD in the server's local time zone (set TZ env var)
function toISODate(unixSeconds) {
  const d = new Date(unixSeconds * 1000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// Date for an expense: explicit date if given, otherwise the day the message was sent
function resolveDate(expense, msg) {
  return expense.customDate || toISODate(msg.date);
}

// Add the amount to an existing Notion entry and build the reply text
async function addToExisting(existing, expense) {
  const currentAmount = existing.properties.Total?.number || 0;
  const newTotal = currentAmount + expense.amount;
  const category = existing.properties.Category?.select?.name;

  const success = await updateNotionEntry(existing.id, newTotal);
  if (!success) return '❌ Failed to update Notion. Please try again.';

  return (
    `✅ Updated!\n` +
    `📝 ${expense.description}\n` +
    (category ? `🏷️ ${category}\n` : '') +
    `💰 +$${expense.amount.toFixed(2)} → $${newTotal.toFixed(2)} total`
  );
}

async function handleMessage(msg) {
  const chatId = msg.chat.id;

  // Parse the expense
  const expense = parseExpense(msg.text);

  if (!expense) {
    await bot.sendMessage(chatId, '❌ Invalid format. Use: Description $Amount [Date]\nExample: Meal $3.5 or Meal $3.5 15/03');
    return;
  }

  // Check for date parsing error
  if (expense.error) {
    await bot.sendMessage(chatId, `❌ ${expense.error}`);
    return;
  }

  const date = resolveDate(expense, msg);

  console.log('=== NEW MESSAGE ===');
  console.log('Description:', expense.description);
  console.log('Amount:', expense.amount);
  console.log('Date:', date);

  // Same description on the same date already exists -> just add to it, no picker needed
  const existing = await findExistingEntry(expense.description, date);
  if (existing) {
    await bot.sendMessage(chatId, await addToExisting(existing, expense));
    return;
  }

  // New entry -> ask for a category
  await bot.sendMessage(
    chatId,
    `📝 ${expense.description}\n` +
    `💰 $${expense.amount.toFixed(2)}\n` +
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
  const original = pickerMsg.reply_to_message;
  const expense = original ? parseExpense(original.text) : null;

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

    const date = resolveDate(expense, original);

    // Re-check: an entry may have been created since the picker was shown
    const existing = await findExistingEntry(expense.description, date);
    if (existing) {
      await edit(await addToExisting(existing, expense));
      return;
    }

    const success = await createNotionEntry(expense.description, category, expense.amount, date);
    await edit(
      success
        ? `✅ Logged!\n` +
          `📝 ${expense.description}\n` +
          `🏷️ ${category}\n` +
          `💰 $${expense.amount.toFixed(2)}\n` +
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
