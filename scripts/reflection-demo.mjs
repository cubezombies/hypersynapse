// About 180 made-up memories of an assistant that helps one person with software, a garden and a household.
// Some belong together on purpose, most do not: a good model answers "nothing" to many of the questions.

/** Tasks that went wrong in related ways: [situation, approach, why it failed, what worked in the end]. */
const TROUBLE = [
  ['Release build of the desktop app failed after switching branches', 'Built again without changes.', 'Old generated files from the other branch were still there', 'Deleted the build folder and built again.'],
  ['Release build of the desktop app failed after pulling changes', 'Reinstalled the packages.', 'The packages were fine; the build folder held stale files', 'Deleted the build folder.'],
  ['Release build of the desktop app showed old text after switching branches', 'Restarted the computer.', 'The build cache still had the old texts', 'Cleared the cache and built again.'],

  ['Reminder for the dentist arrived one hour late', 'Moved the reminder by an hour.', 'It was right until the clocks changed again', ''],
  ['Reminder for the choir arrived one hour early', 'Deleted and created the reminder again.', 'It was stored in universal time and shown in local time', 'Stored the time zone with the reminder.'],
  ['Reminder for the school meeting arrived one hour late', 'Checked the phone settings.', 'The phone was right; the stored time had no time zone', 'Stored the time zone with it.'],

  ['Tomato seedlings died after moving them outside in April', 'Watered them more.', 'The nights were below five degrees', ''],
  ['Pepper seedlings died after moving them outside in early May', 'Put them in bigger pots.', 'One cold night was enough', ''],
  ['Basil seedlings died after moving them outside in April', 'Gave them fertiliser.', 'They had never been hardened off', ''],

  ['Sending the monthly invoice email failed with an attachment error', 'Sent it again.', 'The attachment was 31 MB and the limit is 25 MB', 'Sent a link to the file.'],
  ['Sending the holiday photos email failed with an attachment error', 'Used another address.', 'The limit is the same everywhere at this provider', 'Shared the folder and sent a link.'],

  ['Database migration of the shop stopped halfway with a lock error', 'Ran it a second time.', 'The nightly report was still reading the table', 'Ran it after the report had finished.'],
  ['Database migration of the blog stopped halfway with a lock error', 'Raised the timeout.', 'A backup held the table for ten minutes', 'Paused the backup during the migration.'],

  ['Sourdough bread came out flat and dense on Sunday', 'Baked it longer.', 'The dough had not risen; the kitchen was at 17 degrees', ''],
  ['Sourdough bread came out flat and dense in January', 'Used more flour.', 'It only got drier. The starter was straight from the fridge', '']
];

/** Tasks that went well by one method: [situation, approach]. */
const WORKED = [
  ['Find why the photo page loads slowly', 'Measured first, found one slow request, fixed only that and measured again.'],
  ['Find why the search page loads slowly', 'Measured every step, found a missing index, added it and measured again.'],
  ['Find why the start page loads slowly', 'Recorded a trace, removed the one large script it showed, recorded another trace.'],

  ['Plan a weekend trip to Hamburg for four people', 'Asked for budget and fixed dates first, then offered two plans with prices.'],
  ['Plan a weekend trip to Prague for two people', 'Asked for the budget first, then offered two plans with prices.'],
  ['Plan a weekend trip to the coast for four people', 'Asked what must not be missing and the budget, then offered two plans.'],

  ['Explain the electricity contract in simple words', 'Gave the three numbers that matter, then the notice period, then one recommendation.'],
  ['Explain the insurance contract in simple words', 'Started with what is not covered, then the price, then one recommendation.'],
  ['Explain the phone contract in simple words', 'Gave price and notice period first and one recommendation at the end.'],

  ['Repair the dripping kitchen tap', 'Turned the water off, took a photo of each step, replaced the seal, put it back in reverse order.'],
  ['Repair the dripping bathroom tap', 'Water off, a photo of every step, new cartridge, back together by the photos.'],
  ['Repair the dripping garden tap', 'Water off, photos while taking it apart, new seal, back in reverse order.']
];

/** Nearly alike: some say the same, some disagree, some are both true. [kind, title, body, title, body] */
const CLOSE = [
  ['lesson', 'Ask for the budget before suggesting hotels', 'Without a budget the first suggestions are always wrong.', 'Ask for the budget before suggesting any hotels', 'Without the budget the first suggestions are wrong.'],
  ['lesson', 'Delete the build folder after switching branches', 'Stale files from the other branch break the build.', 'Delete the build folder when switching branches', 'Stale files from another branch break the build.'],
  ['knowledge', 'The basil needs water every day', 'The basil in the kitchen needs water every day in summer.', 'The basil needs water twice a week', 'The basil in the kitchen needs water twice a week in summer.'],
  ['knowledge', 'The heating contract ends in March', 'The heating contract ends on 31 March and renews for a year.', 'The heating contract ends in June', 'The heating contract ends on 30 June and renews for a year.'],
  ['knowledge', 'The front door key is with the Webers', 'A spare front door key is with the Webers on the second floor.', 'The cellar door key is with the Webers', 'A spare cellar door key is with the Webers on the second floor.'],
  ['knowledge', 'The shop server runs version 14 of the database', 'The shop server runs version 14, installed by the host.', 'The shop server runs version 16 of the database', 'The shop server runs version 16, installed by the host.'],
  ['knowledge', 'Bus 12 goes to the station', 'Bus 12 goes to the station every ten minutes.', 'Bus 14 goes to the station', 'Bus 14 goes to the station every twenty minutes.'],
  ['lesson', 'Measure before making a page faster', 'The slow part is rarely the one you expect.', 'Measure first before making a page faster', 'The slow part is rarely the one expected.']
];

/** Used in the same answers again and again: [kind, title, body, kind, title, body] */
const TOGETHER = [
  ['knowledge', 'Last frost is around 15 May here', 'After the Ice Saints the nights stay mild.', 'goal', 'Grow tomatoes on the balcony this year', 'Eight plants, two kinds.'],
  ['entity', 'Mira', 'Sister. Lives in Leipzig, vegetarian.', 'skill', 'Lentil stew for guests', 'Red lentils, cumin, lemon at the end. Serves six.'],
  ['knowledge', 'The nightly report runs from two to three', 'It reads every order table.', 'skill', 'Run a migration on the shop', 'Announce it, make a backup, run it, check the counts.'],
  ['entity', 'Jonas', 'Colleague who reviews the desktop app.', 'knowledge', 'Reviews are faster with one topic each', 'Large changes wait for days.'],
  ['knowledge', 'The car needs winter tyres by November', 'The garage is booked out from the middle of October.', 'goal', 'Ski holiday in the first week of January', 'Drive there, seven hours.'],
  ['source', 'Mail provider: sending limits', 'Attachments up to 25 MB, 500 messages a day.', 'skill', 'Send the monthly invoice', 'Export as PDF, check the number, send before the fifth.']
];

/** Well used and sharing a tag, but never seen together: [tag, kind, title, body] */
const SHARED = [
  ['sleep', 'preference', 'No notifications after nine in the evening', 'Only calls from family.'],
  ['sleep', 'goal', 'Be in bed before eleven on weekdays', 'It worked for two weeks in October.'],
  ['noise', 'entity', 'Mrs Weber', 'Neighbour below. Works nights as a nurse.'],
  ['noise', 'knowledge', 'The washing machine shakes when spinning fast', 'Quiet below 1,000 turns.'],
  ['offline', 'knowledge', 'The train to Leipzig has no network for forty minutes', 'Between the two long tunnels.'],
  ['offline', 'skill', 'Load the notes before a trip', 'Open each notebook once while connected.'],
  ['light', 'knowledge', 'The balcony gets sun from noon to six', 'The left corner stays in the shade.'],
  ['light', 'goal', 'Read outside more often', 'Half an hour after work.'],
  ['allergy', 'entity', 'Ben', 'Nephew, seven. Allergic to nuts.'],
  ['allergy', 'skill', 'Birthday cake that always works', 'Ground almonds, eggs, sugar, forty minutes.']
];

/** Everything else a vault collects. Nothing here was made to fit together. */
const REST = {
  entity: `Anna: best friend since school, teaches chemistry
Paul: father, collects stamps, hard of hearing on the left
Dr Lindner: dentist, closed on Wednesdays
Marta: piano teacher, prefers messages over calls
Tobias: runs the bicycle workshop at the corner
Frau Kern: contact at the tax office
Lena: cousin studying law in Vienna
Rex: Anna's dog, afraid of thunder
Cafe Morgenrot: meeting place, cash only
Studio Nord: customer, logo and website
Hof Sieben: farm shop, eggs on Fridays
Kiosk Emil: accepts parcels until eight
Oskar: plumber, reliable but slow to answer
Choir: rehearses Tuesdays in the old gym
Library card: valid until next summer
Yusuf: plays chess on Thursdays, stronger with black`,
  knowledge: `Compost: no citrus peel, it slows everything down
Router: hidden behind the bookshelf, restart takes three minutes
Boiler: serviced every second autumn
Printer: only takes the large cartridges
Parking: free in Lindenstrasse after six
Balcony floor: must not carry more than 300 kilos per square metre
Museum: free entry on the first Sunday
Icon files: drawn at 24 pixels and exported three times
Customer Studio Nord: pays after thirty days
Rust compiler: needs about eight gigabytes for the large crate
Font licence: covers two websites
Pharmacy: open all night at the main square
Rainwater barrel: holds 210 litres
Old laptop: battery lasts forty minutes
Espresso machine: descale when the lamp blinks twice
Swimming pool: lanes are empty before seven
Staging server: reset every Monday morning
Bank transfers: arrive the same day before two o'clock
Sewing machine: needs size 80 needles for cotton
Attic window: sticks when it is wet
Telescope: Saturn is visible from the garden in autumn
Bicycle: tyre pressure of four bar
Test suite: takes six minutes, half of it in the browser part
Freezer: bottom drawer is colder than the others
Piano: tuned to 442 hertz
Moving boxes: twelve are left in the cellar
Hedge: may not be cut between March and September
Glass recycling: not allowed on Sundays
Wool blanket: washes well at thirty degrees
Domain name: renews in August`,
  source: `The Pragmatic Garden: library book, chapter on soil
Tram timetable: new edition every December
Style guide of Studio Nord: colours and spacing
Tax leaflet for freelancers: thresholds for small businesses
Database manual: chapter on locking
Bread forum: thread about cold kitchens
Tenancy agreement: signed copy in the blue folder
Podcast on sleep: episode about light in the evening
Manual of the washing machine: error codes at the back
Map of cycle paths: printed, 2024 edition
Chemistry notes from Anna: acids and bases
Recipe cards from grandmother: in old handwriting
Release notes of the build tool: cache moved to a new folder
Chess column: endings with rooks
Weather service: warnings by text message
Photo course: exposure in three evenings`,
  goal: `Finish the attic: insulation first
Play one piece by heart: the short waltz
Lower the electricity bill: under fifty a month
Write to Lena: her exams end in February
Learn basic Czech: before the next trip to Prague
Sort the photos of 2025: one month per evening
Run ten kilometres: without walking
Ship the desktop app: a first version for five testers
Read twelve books: seven so far
Fix the squeaking stairs: third and ninth step
Visit the observatory: on a clear Friday
Find a new accountant: before the summer`,
  preference: `Short answers: details only when asked
Metric units: never inches
Morning appointments: not before nine
Vegetarian on weekdays: fish is fine at weekends
Window seat: on trains, facing forward
Dark theme: in every editor
No phone calls: write instead
Sources: always say where a number comes from
Dates: day before month
Plain words: no jargon in letters`,
  skill: `Back up the photos: two drives, one at Anna's
Descale the kettle: vinegar, ten minutes, rinse twice
Export an icon set: grid, outline strokes, three sizes
Write a cancellation letter: number, date, ask for confirmation
Sharpen the kitchen knives: coarse, fine, strop
Tune the bicycle brakes: cable first, then the pads
Prune the apple tree: in February, water shoots first
Set up a new laptop: updates, password manager, editor
Take minutes: decisions first, names second
Pack for a week: one bag, two pairs of shoes`,
  episode: `The attic was measured: 34 square metres
Anna moved to a new flat: fourth floor, no lift
The first tester installed the desktop app: it took two minutes
The hedge was trimmed: three bags of cuttings
The choir sang at the market: rain, but many people
The old printer was given away: Tobias took it
Lunch with Frau Kern: the new form starts in spring
Studio Nord chose the green logo: second draft
The rainwater barrel froze: it did not crack
Ben visited for a weekend: he liked the telescope
The library card was renewed: online, at once
The piano was moved: two people, one hour
A night at the observatory: clouds until midnight
The boiler was serviced: new valve
Parcel for Lena sent: arrived after two days
The stairs were painted: still squeaking
Paul turned seventy: dinner for eleven`
};

/** Fill an empty vault. Returns how many memories it then holds. */
export async function fillDemoVault({ modelApi, userApi }) {
  let n = 0;
  const write = async (kind, title, body, tags = []) => { n += 1; return (await modelApi.write({ kind, title, body, tags })).memory.id; };
  for (const [situation, approach, why, worked] of TROUBLE) {
    n += 1;
    await modelApi.recordExperience({ situation, approach, failed: [{ tried: approach, why }], ...(worked && { worked }), outcome: worked ? 'partial' : 'failure' });
  }
  for (const [situation, approach] of WORKED) { n += 1; await modelApi.recordExperience({ situation, approach, outcome: 'success' }); }
  for (const [kind, t1, b1, t2, b2] of CLOSE) { await write(kind, t1, b1); await write(kind, t2, b2); }
  for (const [k1, t1, b1, k2, t2, b2] of TOGETHER) {
    const memoryIds = [await write(k1, t1, b1), await write(k2, t2, b2)];
    for (let i = 0; i < 4; i += 1) await userApi.feedback({ memoryIds, helpful: true });
  }
  for (const [tag, kind, title, body] of SHARED) {
    await write(kind, title, body, [tag]);
    for (let i = 0; i < 4; i += 1) await modelApi.recall({ query: title, tokenBudget: 60 });
  }
  for (const [kind, lines] of Object.entries(REST)) {
    for (const line of lines.split('\n')) {
      const [title, body] = line.split(/: (.*)/s);
      await write(kind, title, `${body[0].toUpperCase()}${body.slice(1)}.`);
    }
  }
  return n;
}
