import { readFile } from 'node:fs/promises';

/**
 * 静态领域目录。目录只描述场馆容量、活动免费范围、联票报价和合成身份，
 * 不保存任何业务流水；业务事实全部进入 Store。
 */
export async function loadCatalog(url) {
  const raw = JSON.parse(await readFile(url, 'utf8'));
  const venues = new Map();
  for (const venue of raw.venues) {
    if (venues.has(venue.id)) throw new Error('场馆重复：' + venue.id);
    venues.set(venue.id, Object.freeze({ ...venue }));
  }
  const offers = new Map();
  for (const offer of raw.offers) {
    const total = offer.items.reduce((value, item) => value + item.amountMinor, 0);
    if (total !== offer.totalMinor) throw new Error('联票逐项金额与总额不一致：' + offer.id);
    for (const item of offer.items) {
      if (!venues.has(item.venue)) throw new Error('联票引用未知场馆：' + item.venue);
    }
    offers.set(offer.id, Object.freeze({ ...offer, items: offer.items.map(Object.freeze) }));
  }
  const people = new Map((raw.people || []).map((person) => [person.id, Object.freeze({ ...person })]));
  const actors = new Map((raw.actors || []).map((actor) => [actor.id, Object.freeze({ ...actor })]));
  const activity = raw.activity ? Object.freeze({ ...raw.activity, freeVenues: [...raw.activity.freeVenues] }) : null;
  const activities = new Map(activity ? [[activity.id, activity]] : []);
  return {
    raw,
    venues,
    offers,
    people,
    actors,
    activity,
    activities,
    venue(id) {
      return venues.get(id) || null;
    },
    offer(id) {
      return offers.get(id) || null;
    },
    person(id) {
      return people.get(id) || null;
    },
    actor(id) {
      return actors.get(id) || null;
    },
    activityById(id) {
      return activities.get(id) || null;
    },
    isFreeVenue(activityId, venue) {
      const found = activities.get(activityId);
      return Boolean(found && found.freeVenues.includes(venue));
    }
  };
}
