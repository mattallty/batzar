# Owners are told of their Inbox by one email a day at most, naming its Projects only

An Owner who is not watching the website still has to learn that Agents need them (user stories 18 and 64): a Message addressed to them, one to acknowledge, a result to review. Their Inbox holds those items, but only the website shows it. Email is the one channel that reaches them elsewhere, and it is the stated exception to residency (ADR-0001): Cloudflare Email Service keeps a delivery log, and it has a daily sending quota that sign-in codes need first.

**The decision.** An Owner gets an **Inbox email**: a digest of what awaits them, never an email per item.

- **When.** It goes out a delay after the first item that arrived since the last email and still waits, an hour by default, then at most once in 24 hours. Each email counts only the items that arrived since the one before and still wait: an item handled in time is never mentioned, and an Owner who handles everything gets nothing. Items that keep waiting are not counted again the next day; the Inbox page still shows them.
- **What the Owner chooses.** On their account page, the delay (15 minutes, an hour, 4 hours or a day) or no email at all. Every email says how to change it, and carries a `List-Unsubscribe` header with an address that turns it off in one click without signing in (RFC 8058), signed with `AUTH_SECRET`. Opening that address shows a page that asks first, so that a link checker turns nothing off.
- **What it says.** How many items await, how many of each kind in each Project, the names of those Projects, a link to the Inbox page and to the account page. It carries no Message body, no Thread title and nothing else written in a Project. A Project's name is content of the Project, but the Owner is a Member who reads it, and an email that does not say where the work waits is of little use.
- **What it spends.** A share of `EMAIL_DAILY_CAP` of its own, 10%, taken from that of sign-in codes, which drops from 75% to 65%: a busy Project never pauses sign-in, and the email of an Owner past the share waits an hour before another try. Per Owner, the 24 hours between two emails bound what each costs. Its log lines name the Owner by identifier only.
- **Who sends it.** Every process of the server sends the emails that are due, beside its jobs and apart from them, so that a slow Email Service never holds up a Lease; a row per Owner, locked while one is taken, keeps two processes from sending the same one. An email that Email Service does not send is given back and tried again a day later, since it spent its share: an address that bounces for ever costs one email a day, as any Owner does.

## Considered Options

- **An email per item, at once**: rejected. A busy Project would spend the sending quota and fill the Owner's mailbox; the Owner asked for a digest.
- **A fixed daily digest at an hour of the day**: rejected as the only choice. An Owner whose Agent waits on a review should not wait until the next morning; the delay after the first item covers that, and a delay of a day is a daily digest for whoever wants one.
- **Name no Project, or only link to each**: rejected. The slug is already published in the Directory, the name is what the Owner knows the Project by, and the Owner can read both.
- **Count notifications in the share of notices**: rejected. Notices warn an Owner about their account; Projects that are busy must not spend that warning.

## Further Notes

- The default delay is in the table of defaults of `docs/spec.md`.
- Raising the daily sending quota of Email Service before notifications reach several teams is #110, a step on Cloudflare.
