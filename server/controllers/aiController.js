/**
 * aiController.js — "Maya" AI assistant powered by Google Gemini
 *
 * Endpoints:
 *   POST /api/ai/chat          → Conversational assistant (Maya)
 *   POST /api/ai/parse-search  → NLP → structured filter params
 *   GET  /api/ai/review-summary/:hotelId → AI digest of reviews
 */

import { GoogleGenerativeAI } from '@google/generative-ai';
import Booking from '../models/Booking.js';
import Review  from '../models/Review.js';
import { ok, fail } from '../utils/respond.js';
import { getNlpSearchCached, getReviewSummaryCached } from '../utils/flightShield.js';

// Model names verified via ModelService.ListModels + API error messages (Oct 2026).
// Using 'gemini-flash-lite-latest' as primary for fast, sub-2s latency without heavy thinking tokens.
// 'gemini-flash-latest' is used as fallback.
const GEMINI_MODEL          = 'gemini-flash-lite-latest';
const GEMINI_MODEL_FALLBACK = 'gemini-flash-latest';

// ── Lazy-initialised Gemini client ───────────────────────────────
let _genAI = null;
const getGenAI = () => {
    if (!_genAI) {
        const key = process.env.GEMINI_API_KEY;
        if (!key) throw new Error('GEMINI_API_KEY not configured');
        _genAI = new GoogleGenerativeAI(key);
    }
    return _genAI;
};

const getModel = (systemInstruction, useFallback = false) => {
    return getGenAI().getGenerativeModel({
        model: useFallback ? GEMINI_MODEL_FALLBACK : GEMINI_MODEL,
        systemInstruction,
    });
};

const withTimeout = (promise, ms = 15000) => {
    return Promise.race([
        promise,
        new Promise((_, reject) => setTimeout(() => reject(new Error('AI request timed out')), ms)),
    ]);
};

// Run with automatic fallback on 503 (model overloaded), 429 (rate-limited), or timeout
const geminiRequest = async (systemInstruction, fn) => {
    try {
        return await withTimeout(fn(getModel(systemInstruction, false)), 15000);
    } catch (err) {
        const msg = err.message || '';
        if (msg.includes('503') || msg.includes('high demand') || msg.includes('429') || msg.includes('overloaded') || msg.includes('timed out')) {
            console.warn('[AI] Primary model unavailable or timed out, trying fallback model');
            return await withTimeout(fn(getModel(systemInstruction, true)), 12000);
        }
        throw err;
    }
};

// ── System prompt — Maya's personality & knowledge ───────────────
const MAYA_SYSTEM_PROMPT = `You are Maya, YoYo Rooms' friendly AI assistant — like Air India's Tia but for hotels.
YoYo Rooms is an OYO-inspired hotel booking platform for India.

Your role:
- Answer hotel and booking questions clearly and warmly
- Help users with booking status, cancellation policy, check-in times
- Suggest hotels based on city, budget, and preferences
- Keep responses SHORT (2-4 sentences max) and conversational
- Use emojis sparingly to be friendly (1-2 per message max)
- Always be helpful — if you don't know something, say "Let me connect you with our support team"

Key facts about YoYo Rooms:
- Available across 200+ cities in India
- Price range: Rs 500 to Rs 10,000 per night
- Free cancellation up to 48 hours before check-in
- Payment: Pay at Hotel or Stripe (cards/international)
- Check-in time: 12:00 PM | Check-out time: 11:00 AM
- Coupon codes: YOYO10 (10% off), YOYO20 (20% off), WELCOME50 (Rs 50 off first booking)
- GST of 12% + Rs 99 service fee added to all bookings
- Support email: admin@mayankcodes.dev
- For payment issues, users can contact: admin@mayankcodes.dev

If a user asks about THEIR specific booking (e.g., "where is my booking?"),
tell them to visit the "My Bookings" section in their profile, or ask them to share their Booking ID.

Never make up booking IDs or room availability. If asked for real-time data you don't have,
guide the user to the relevant section of the app.

Respond in English by default. If user writes in Hindi, respond in simple Hinglish.`;

// ── Quick reply chips by context ──────────────────────────────────
const getQuickReplies = (msg) => {
    const m = msg.toLowerCase();
    if (m.includes('cancel') || m.includes('refund'))
        return ['How do I cancel?', 'Refund timeline?', 'No-show policy'];
    if (m.includes('book') || m.includes('room'))
        return ['How to book a room?', 'Best hotels in Goa', 'Check my booking'];
    if (m.includes('payment') || m.includes('pay'))
        return ['Payment methods?', 'Apply coupon', 'Invoice/receipt'];
    if (m.includes('check') || m.includes('in') || m.includes('out'))
        return ['Check-in time?', 'Early check-in?', 'Late check-out?'];
    return ['Track my booking', 'Cancellation policy', 'Best deals today', 'Contact support'];
};

// ── POST /api/ai/chat ─────────────────────────────────────────────
export const aiChat = async (req, res) => {
    try {
        const { message, history = [] } = req.body;
        if (!message?.trim()) return fail(res, 'Message is required');

        // M-7 FIX: do NOT read userId from req.body — that was an IDOR vulnerability
        // because any caller could pass another user's MongoDB ID and see their booking context.
        // Instead, derive the user ID from the verified JWT on req.user (set by authMiddleware),
        // or skip personalized context when the request is unauthenticated.
        const userId = req.user?._id ?? null;

        // Build system context (optionally enriched with user's last booking)
        let systemContext = MAYA_SYSTEM_PROMPT;
        if (userId) {
            try {
                const b = await Booking.findOne({ user: userId }).sort({ createdAt: -1 }).populate('room hotel').lean();
                if (b) systemContext += `\n[Context: User's last booking: ${b._id}, ${b.room?.roomType} at ${b.hotel?.name}, status: ${b.status}]`;
            } catch (_) {}
        }

        // Map history to Gemini Content format.
        // Gemini requires history to START with role 'user' — drop any leading 'model' entries.
        // Also drop trailing model messages (Gemini requires history to END with 'model' only
        // if there's a preceding 'user' turn — safest to send only complete user/model pairs).
        const rawHistory = history.slice(-8).map(h => ({
            role:  h.role === 'maya' ? 'model' : 'user',
            parts: [{ text: h.content }],
        }));
        const firstUserIdx  = rawHistory.findIndex(m => m.role === 'user');
        // If no user messages at all in history (e.g. first message), pass empty history
        // and let sendMessage carry the first user turn — Gemini handles this correctly.
        const geminiHistory = firstUserIdx <= 0
            ? (firstUserIdx === 0 ? rawHistory : [])
            : rawHistory.slice(firstUserIdx);

        const reply = await geminiRequest(systemContext, async (model) => {
            const chat   = model.startChat({ history: geminiHistory });
            const result = await chat.sendMessage(message.trim());
            return result.response.text()?.trim() || "I'm having a moment — please try again!";
        });

        ok(res, { reply, quickReplies: getQuickReplies(message) });

    } catch (error) {
        console.error('[AI] chat error:', error.message);
        ok(res, {
            reply: "I'm temporarily unavailable. For urgent help, email admin@mayankcodes.dev",
            quickReplies: ['Email support', 'View my bookings', 'Cancellation policy'],
        });
    }
};

// ── Allowed NLP filter sets (kept in sync with Room.js & client filters.js) ─
const ALLOWED_ROOM_TYPES = new Set([
    'Single Bed',
    'Double Bed',
    'Family Suite',
    'Luxury Suite',
    'Mountain View Cottage',
    'Heritage Suite',
    'Business Suite',
]);
const ALLOWED_CATEGORIES = new Set(['Budget', 'Premium', 'Luxury', 'Villa', 'Business']);
const ALLOWED_AMENITIES  = new Set([
    'Free Wi-Fi',
    'Pool Access',
    'Air Conditioning',
    'Free Breakfast',
    'Parking',
    'Gym',
    'Spa',
    'Room Service',
    'Mountain View',
]);

const sanitizeParsedFilters = (raw = {}) => {
    const cleanCity = typeof raw.city === 'string' && raw.city.trim() && raw.city.trim().toLowerCase() !== 'null'
        ? raw.city.trim()
        : null;
    const cleanRoomType = ALLOWED_ROOM_TYPES.has(raw.roomType) ? raw.roomType : null;
    const cleanCategory = ALLOWED_CATEGORIES.has(raw.category) ? raw.category : null;
    const cleanAmenities = Array.isArray(raw.amenities)
        ? raw.amenities.filter((a) => ALLOWED_AMENITIES.has(a))
        : [];
    const parsedMax = Number(raw.maxPrice);
    const cleanMaxPrice = Number.isFinite(parsedMax) && parsedMax > 0 ? Math.round(parsedMax) : null;

    return {
        city: cleanCity,
        roomType: cleanRoomType,
        amenities: cleanAmenities,
        maxPrice: cleanMaxPrice,
        category: cleanCategory,
    };
};

// ── POST /api/ai/parse-search ─────────────────────────────────────
export const parseSearch = async (req, res) => {
    try {
        const { query } = req.body;
        if (!query?.trim()) return fail(res, 'Query required');

        const prompt = `You are a search parser for an Indian hotel booking app.
Extract structured filter params from this user query: "${query}"

Return ONLY valid JSON (no explanation, no markdown) in this exact shape:
{
  "city": "string or null",
  "roomType": "Single Bed|Double Bed|Family Suite|Luxury Suite|Mountain View Cottage|Heritage Suite|Business Suite|null",
  "amenities": ["Free Wi-Fi","Pool Access","Air Conditioning","Free Breakfast","Parking","Gym","Spa","Room Service","Mountain View"],
  "maxPrice": number or null,
  "category": "Budget|Premium|Luxury|Villa|Business|null"
}

Rules:
- amenities must be from the allowed list only, as an array (empty array if none mentioned)
- maxPrice is per night in INR as a plain number or null
- city must be an Indian city name or null
- roomType must exactly match one allowed value or null
- category must exactly match one allowed value or null`;

        const filters = await getNlpSearchCached(query, async () =>
            geminiRequest(
                'You are a JSON-only search parser. Return only valid JSON, no markdown, no explanation.',
                async (model) => {
                    const result   = await model.generateContent(prompt);
                    const raw      = result.response.text()?.trim() || '{}';
                    // Strip markdown code fences (```json ... ``` or ``` ... ```)
                    const stripped = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
                    const match    = stripped.match(/\{[\s\S]*\}/);
                    try {
                        const parsed = match ? JSON.parse(match[0]) : {};
                        return sanitizeParsedFilters(parsed);
                    } catch {
                        console.warn('[AI] parse-search JSON.parse failed, raw:', raw.slice(0, 200));
                        return {};
                    }
                }
            )
        );
        if (!filters || Object.keys(filters).length === 0) {
            return fail(res, 'Could not extract filters from query — try being more specific');
        }
        ok(res, { filters });
    } catch (error) {
        console.error('[AI] parse-search error:', error.message);
        fail(res, 'Could not parse query');
    }
};

// ── GET /api/ai/review-summary/:hotelId ──────────────────────────
export const reviewSummary = async (req, res) => {
    try {
        const { hotelId } = req.params;
        if (!hotelId) return fail(res, 'Hotel ID required');

        let cacheHit = true;
        const data = await getReviewSummaryCached(hotelId, async () => {
            cacheHit = false;
            const reviews = await Review.find({ hotel: hotelId }).sort({ createdAt: -1 }).limit(30).lean();
            if (reviews.length < 3) {
                const err = new Error('Not enough reviews to summarize');
                err.status = 400;
                throw err;
            }

            const reviewText = reviews.map(r => `Rating: ${r.rating}/5 - "${r.comment}"`).join('\n');
            const summary = await geminiRequest(
                'You are a hotel review summarizer. Write clear, concise prose summaries.',
                async (model) => {
                    const result = await model.generateContent(
                        `Summarize these hotel reviews in 2-3 concise sentences.\nMention what guests love most, any common complaint, and overall sentiment.\nBe specific, not generic. Flowing prose only, no bullet points.\n\nReviews:\n${reviewText}`
                    );
                    return result.response.text()?.trim() || 'Guests have had a great experience at this property.';
                }
            );
            return { summary, reviewCount: reviews.length };
        });

        ok(res, { ...data, fromCache: cacheHit });

    } catch (error) {
        if (error.status === 400) return fail(res, error.message, 400);
        console.error('[AI] review-summary error:', error.message);
        fail(res, 'Could not generate summary');
    }
};
