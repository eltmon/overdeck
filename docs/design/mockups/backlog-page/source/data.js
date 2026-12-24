// Invented project "fernway", a trail-guide app. Nothing here is a real project, person or ticket.
const ZONES = [
  ['offline', 'Offline sync', 'app/offline/**, server/tiles/**'], ['map', 'Map drawing', 'app/map/**'], ['photos', 'Photo uploads', 'app/photos/**, server/media/**'],
  ['billing', 'Billing', 'server/billing/**'], ['signin', 'Sign-in', 'server/auth/**, app/account/**'], ['trail', 'Trail page', 'app/trail/**'],
  ['search', 'Search', 'server/search/**, app/search/**'], ['notify', 'Notifications', 'server/notify/**'], ['import', 'Trail import', 'server/import/**'],
  ['nav', 'Navigation', 'app/navigate/**'], ['edits', 'Trail editing', 'app/editor/**'], ['lists', 'Saved lists', 'app/lists/**'],
  ['admin', 'Ranger tools', 'admin/**'], ['settings', 'Settings screens', 'app/settings/**'], ['watch', 'Watch app', 'watch/**'],
];
const SLOTS = 10;
const BOOK = 'December fixes';
// number, title, size, age, state, rank, epic, zones ("id" from the plan, "id~82" sequencer guess in %), why it has this rank
// state: b building, r in review, m ready to merge, s stalled, p planned and released, q in the active order book without a plan,
//        x planned but not released, u no plan, k parked, v never start, o planner objected, e epic
const ISSUES = [
  [212, 'Download the map tiles for a whole region', 'L', '4 m', 'b', 1, 180, 'offline', 'Four other offline issues wait for it.', 'running tests'],
  [219, 'Merge trail edits made offline on two devices', 'M', '1 m', 'b', 5, 180, 'edits', 'Hikers lose edits today.', 'writing code'],
  [226, 'Resume a photo upload after a lost connection', 'M', '9 m', 'b', 6, 0, 'photos', 'One in nine uploads fails on a weak signal.', 'writing code'],
  [228, 'Open the map where the hiker left it', 'S', '2 m', 'b', 11, 0, 'map', 'Small and asked for often.', 'running quality gates'],
  [229, 'Email a receipt after a yearly renewal', 'M', '12 m', 'b', 14, 0, 'billing', 'Support answers this by hand each week.', 'writing code'],
  [207, 'Sign in with a passkey', 'M', '6 m', 'r', 4, 0, 'signin', 'The group hikes epic needs accounts that cannot be shared.', 'PR #418, checks running', 'In review'],
  [214, 'Elevation chart shows feet as metres', 'S', '18 m', 'r', 7, 0, 'trail', 'Wrong numbers on every trail page.', 'PR #421, two reviewers reading', 'In review'],
  [221, 'Find trails by the name of a nearby town', 'M', '31 m', 'r', 9, 0, 'search', 'Half of all searches use a town name.', 'PR #423, checks failing', 'Blocked', 'stuck'],
  [203, 'Weekly digest goes out twice when the clocks change', 'S', '40 m', 'm', 10, 0, 'notify', 'It annoys every subscriber twice a year.', 'PR #415, approved and green', 'Ready to merge', 'need'],
  [198, 'Import a GPX file that holds several tracks', 'M', '5 h', 's', 13, 0, 'import', 'Clubs share routes this way.', 'no agent is working on it', 'Stalled', 'wait'],

  [180, 'Offline maps', 'XL', '3 mo', 'e', 2, 0, '', 'The most requested feature.'],
  [181, 'Trail conditions reported by hikers', 'L', '2 mo', 'e', 12, 0, '', 'Rangers asked for it before spring.'],
  [182, 'Group hikes', 'XL', '4 mo', 'e', 30, 0, '', 'Useful, but not before offline maps.'],

  [234, 'Show how much space each region uses', 'M', '41 d', 'p', 15, 180, 'settings', 'People need it as soon as they can download a region.'],
  [236, 'Update downloaded regions in the background', 'M', '41 d', 'p', 16, 180, 'offline', 'Old tiles are worse than none.'],
  [238, 'Search inside a downloaded region', 'M', '40 d', 'p', 17, 180, 'search', 'Search is the way in for most hikers.'],
  [240, 'Draw a recorded route over offline tiles', 'M', '40 d', 'p', 20, 180, 'map', 'Closes the loop from planning to walking.'],
  [241, 'Warn before a downloaded region expires', 'S', '38 d', 'p', 24, 180, 'notify', 'Prevents a blank map on the trail.'],
  [243, 'Offline maps on the watch', 'L', '38 d', 'u', 44, 180, 'watch~88', 'Wanted, but the phone comes first.'],
  [244, 'Help pages for offline maps', 'S', '36 d', 'u', 45, 180, '', 'Written last, when the screens stop moving.'],

  [250, 'Report a closed trail with a photo', 'M', '29 d', 'p', 18, 181, 'photos', 'The start of the whole epic.'],
  [251, 'Show trail closures on the map', 'M', '29 d', 'p', 21, 181, 'map', 'This is what hikers will see.'],
  [252, 'Tell followers when a trail closes', 'S', '29 d', 'p', 25, 181, 'notify', 'Saves a wasted drive.'],
  [253, 'Check reports before they appear', 'M', '28 d', 'p', 22, 181, 'admin', 'Without it anyone can close any trail.'],
  [254, 'Reports expire after 14 days', 'S', '28 d', 'p', 33, 181, 'admin', 'Keeps the map honest.'],
  [255, 'Weekly summary of conditions for rangers', 'S', '27 d', 'u', 46, 181, 'notify~74', 'Rangers can live without it at first.'],

  [260, 'Invite hikers to a planned hike', 'L', '3 mo', 'k', 31, 182, 'notify~71', 'Waits for a decision about guests without an account.'],
  [261, 'One packing list for the whole group', 'M', '3 mo', 'p', 34, 182, 'lists', 'The most liked idea in the epic.'],
  [262, 'Pick a meeting point on the map', 'S', '3 mo', 'x', 35, 182, 'map', 'Easy once a hike can be shared.'],
  [263, 'Share a live position during a hike', 'L', '3 mo', 'o', 36, 182, 'nav~90', 'The planner asks how long positions are kept.'],

  [270, 'Save a trail from the search results', 'S', '12 d', 'p', 3, 0, 'lists', 'Two taps fewer on the busiest screen.'],
  [271, 'Keep the screen on while navigating', 'S', '19 d', 'p', 8, 0, 'nav', 'The top complaint in store reviews.'],
  [272, 'Sunset time is wrong near a time zone border', 'S', '23 d', 'p', 19, 0, 'trail', 'A safety problem for evening hikes.'],
  [273, 'Export a hike as a GPX file', 'M', '2 mo', 'p', 23, 0, 'import', 'The other half of import.'],
  [274, 'Group trailheads when the map is zoomed out', 'M', '33 d', 'p', 26, 0, 'map', 'The country view is unreadable now.'],
  [275, 'Dark map style', 'S', '2 mo', 'p', 28, 0, 'map', 'Asked for, but nobody is stuck without it.'],
  [276, 'Refund a yearly plan from the account page', 'M', '35 d', 'p', 27, 0, 'billing', 'Support does eight a week by hand.'],
  [277, 'Forgive spelling mistakes in trail search', 'S', '26 d', 'p', 29, 0, 'search', 'A tenth of searches find nothing.'],
  [278, 'Sign out on every device at once', 'S', '44 d', 'p', 32, 0, 'signin', 'Needed after a lost phone.'],
  [279, 'Spoken directions at a fork', 'M', '2 mo', 'p', 37, 0, 'nav', 'Good on narrow paths, not urgent.'],
  [280, 'Trail count on the ranger page is off by one', 'XS', '8 d', 'p', 38, 0, 'admin', 'A ten-minute fix that rangers mention often.'],
  [245, 'Watch ignores the unit setting', 'S', '15 d', 'p', 39, 0, 'watch', 'A small bug with a clear cause.'],
  [287, 'Give every saved list a fixed id', 'S', '11 d', 'p', 53, 0, 'lists', 'Dull on its own, but saving from search needs it.'],

  [281, 'Photo order changes after an edit', 'S', '9 d', 'q', 40, 0, 'photos~80', 'Annoying, easy to repeat.'],
  [282, 'Account page is slow with many hikes', 'M', '16 d', 'q', 41, 0, 'signin~64', 'Slow for the most active hikers.'],
  [283, 'Typing a height in feet is refused', 'XS', '6 d', 'q', 42, 0, 'edits~77', 'A one-line check is too strict.'],

  [284, 'Choose which alerts reach the phone', 'M', '37 d', 'x', 43, 0, 'notify,settings~60', 'Fewer people would turn all alerts off.'],
  [285, 'Show the last sync time', 'XS', '21 d', 'x', 47, 0, 'settings', 'Tiny, and it answers a common question.'],
  [286, 'Compare two trails side by side', 'M', '2 mo', 'x', 48, 0, 'trail', 'Nice to have.'],
  [288, 'Bigger text on the trail page', 'S', '24 d', 'x', 49, 0, 'trail', 'Some hikers cannot read it in sunlight.'],
  [289, 'Pay by bank transfer', 'M', '3 mo', 'x', 50, 0, 'billing', 'Three clubs asked for it.'],

  [290, 'Filter trails by shade', 'M', '2 mo', 'u', 51, 0, 'search~81', 'Popular in summer only.'],
  [291, 'Suggest a trail for the weather today', 'L', '3 mo', 'u', 52, 0, '', 'Too vague to build as written.', '', '', '', 'refine'],
  [292, 'Archive old hikes', 'S', '4 mo', 'u', 54, 0, 'lists~69', 'Lists get long after a few years.'],
  [293, 'Crash report has no app version', 'S', '13 d', 'u', 55, 0, '', 'Slows down every crash fix.'],
  [294, 'Trail page in Welsh', 'M', '5 mo', 'u', 56, 0, 'trail~58', 'One park asked for it.'],
  [295, 'Old tablet layout for landscape', 'M', '9 mo', 'u', 57, 0, '', 'The tablet layout was replaced in summer.', '', '', '', 'stale'],
  [296, 'Rate a trail after the hike', 'S', '3 mo', 'u', 58, 0, 'trail~73', 'More ratings help everyone.', '', '', '', 'refine'],
  [297, 'Print a trail with its map', 'M', '6 mo', 'u', 59, 0, 'map~76', 'Rangers print for notice boards.'],
  [298, 'Badges for long hikes', 'M', '7 mo', 'u', 60, 0, '', 'Fun, but it helps nobody find a trail.'],
  [299, 'Move the old importer to the job queue', 'M', '8 mo', 'u', 61, 0, 'import~92', 'The importer was rewritten since.', '', '', '', 'stale'],
  [301, 'Sell printed maps', 'XL', '10 mo', 'k', 62, 0, 'billing~70', 'Parked until there is a partner.'],
  [302, 'Show adverts on free accounts', 'L', '11 mo', 'v', 63, 0, '', 'Ruled out.'],
  [303, 'Trail photos load twice on slow phones', 'S', '1 d', 'u', null, 0, '', ''],
  [304, 'Wrong icon for a ferry crossing', 'XS', 'today', 'u', null, 0, '', ''],
];
// blocker, dependent, source: "issue" written in the issue, "you" added by hand, a number = the sequencer's confidence in %
const EDGES = [
  [212, 234, 'issue'], [212, 236, 'issue'], [212, 238, 'issue'], [236, 240, 'issue'], [236, 241, 84], [238, 243, 78], [240, 243, 'issue'], [234, 244, 72], [241, 244, 75],
  [219, 236, 55], [234, 241, 48],
  [250, 251, 'issue'], [250, 252, 'issue'], [250, 253, 'issue'], [253, 254, 81], [252, 255, 74], [253, 255, 'issue'], [253, 251, 62],
  [207, 182, 'issue'], [260, 261, 'issue'], [260, 262, 76], [260, 263, 'issue'],
  [287, 270, 'issue'], [274, 275, 46], [221, 277, 58], [203, 284, 52],
];
