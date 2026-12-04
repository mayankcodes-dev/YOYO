/**
 * flightShield.test.js — regression tests for flight-shield request coalescing & caching
 */
import { describe, it, expect, beforeEach } from '@jest/globals';
import mongoose from 'mongoose';
import {
  getRoomsCached,
  invalidateRoomsCache,
  getReviewsCached,
  getReviewSummaryCached,
  invalidateHotelReviews,
  getNlpSearchCached,
  getAdminStatsCached,
  clearAllShields,
} from '../../utils/flightShield.js';

describe('flightShield integration', () => {
  beforeEach(() => {
    clearAllShields();
  });

  it('coalesces concurrent room reads into one loader call and clones payloads', async () => {
    const fakeRoomId  = new mongoose.Types.ObjectId();
    const fakeHotelId = new mongoose.Types.ObjectId();
    let calls = 0;
    const loader = async () => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 20));
      return {
        rooms: [{
          _id: fakeRoomId,
          hotel: { _id: fakeHotelId, name: 'Test Hotel' },
          pricePerNight: 1200,
          createdAt: new Date('2026-01-01T00:00:00Z'),
        }],
      };
    };

    const results = await Promise.all(
      Array.from({ length: 15 }, () => getRoomsCached({ page: 1, limit: 12 }, loader))
    );

    expect(calls).toBe(1);
    expect(results).toHaveLength(15);
    // Ensure BSON ObjectIds serialize as hex strings, never { buffer: ... } after structuredClone
    expect(typeof results[0].rooms[0]._id).toBe('string');
    expect(results[0].rooms[0]._id).toBe(fakeRoomId.toString());
    expect(results[0].rooms[0].hotel._id).toBe(fakeHotelId.toString());

    // Mutating one caller's result must not corrupt cached copy for the next caller
    results[0].rooms[0].pricePerNight = 99999;
    const next = await getRoomsCached({ page: 1, limit: 12 }, loader);
    expect(next.rooms[0].pricePerNight).toBe(1200);
    expect(next.rooms[0].hotel._id).toBe(fakeHotelId.toString());
    expect(calls).toBe(1);

    // Invalidating rooms cache forces next read to re-query loader
    await invalidateRoomsCache();
    await getRoomsCached({ page: 1, limit: 12 }, loader);
    expect(calls).toBe(2);
  });

  it('normalizes NLP search queries and avoids caching empty results', async () => {
    let calls = 0;
    const loader = async () => {
      calls += 1;
      return { city: 'Goa', maxPrice: 4000 };
    };

    await Promise.all([
      getNlpSearchCached('  Hotel in   GOA under 4000 ', loader),
      getNlpSearchCached('hotel in goa under 4000', loader),
    ]);
    expect(calls).toBe(1);

    // Empty object should not enter cache
    let emptyCalls = 0;
    const emptyLoader = async () => {
      emptyCalls += 1;
      return {};
    };
    await getNlpSearchCached('unknown query', emptyLoader);
    await getNlpSearchCached('unknown query', emptyLoader);
    expect(emptyCalls).toBe(2);
  });

  it('invalidates both hotel reviews and review summary on review mutation', async () => {
    let revCalls = 0;
    let sumCalls = 0;
    await getReviewsCached('h1', async () => {
      revCalls += 1;
      return { reviews: [{ _id: 'rev1', rating: 5 }], avgRating: 5, totalReviews: 1, distribution: [] };
    });
    await getReviewSummaryCached('h1', async () => {
      sumCalls += 1;
      return { summary: 'Great stay.', reviewCount: 3 };
    });

    await invalidateHotelReviews('h1');

    await getReviewsCached('h1', async () => {
      revCalls += 1;
      return { reviews: [], avgRating: 0, totalReviews: 0, distribution: [] };
    });
    await getReviewSummaryCached('h1', async () => {
      sumCalls += 1;
      return { summary: 'Updated summary.', reviewCount: 4 };
    });

    expect(revCalls).toBe(2);
    expect(sumCalls).toBe(2);
  });

  it('coalesces concurrent admin stats queries', async () => {
    let calls = 0;
    const loader = async () => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 15));
      return { users: 10, hotels: 5, rooms: 158, bookings: 20, reviews: 4, totalRevenue: 50000 };
    };

    const all = await Promise.all([
      getAdminStatsCached(loader),
      getAdminStatsCached(loader),
      getAdminStatsCached(loader),
    ]);
    expect(calls).toBe(1);
    expect(all[2].rooms).toBe(158);
  });
});
