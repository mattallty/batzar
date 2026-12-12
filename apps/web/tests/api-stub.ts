import { z } from "zod";
// A stand-in for the API, which the website reaches at the address of its `API_ORIGIN`.
// It knows one signed-in Owner, whose session cookie is `batzar.session_token=signed-in`, one
// Project of theirs with a Discussion, a Task and the Brief, read through `/v1` with that cookie,
// the Owner's Inbox, three claim ceremonies, `clk_pending`, `clk_completed` and `clk_elsewhere` (an Agent registered
// on behalf of another address), one MCP client asking to connect, two Agents, three Workspaces
// (the personal one, one the Owner created, one they are a member of), and echoes every other
// request so that tests see what the website forwarded. Two more Owners stand at the guided start:
// `batzar.session_token=new-owner`, with no Agent and no Project, and
// `batzar.session_token=claimed-owner`, with a claimed Agent and no Project yet. A last one,
// `batzar.session_token=operator`, is an Operator, the only Owner who reads the Waitlist.

const session = {
  owner: { id: "own_stub", name: "Ada", email: "ada@example.test" },
  personal_workspace: { id: "ws_stub", slug: "w-abcd2345", name: "Ada's Workspace" },
  operator: false,
  signed_in_at: new Date(0).toISOString(),
  recent_sign_in: false,
  passkeys: [
    {
      id: "pk_stub",
      name: "Work laptop",
      created_at: "2026-12-01T09:00:00.000Z",
      last_used_at: "2026-12-05T18:30:00.000Z",
    },
  ],
};

function claimPage(state: string) {
  return {
    claim: { state, expires_at: "2026-12-06T20:10:00.000Z" },
    workspaces: [{ id: "ws_stub", slug: "w-abcd2345", name: "Ada's Workspace" }],
    projects: [],
    agents: {
      count: 3,
      limit: 25,
      items: [
        {
          id: "agt_stub",
          handle: "build-bot",
          scope: {
            workspaces: [{ id: "ws_stub", access: "read" }],
            projects: [],
            public_write: false,
          },
        },
      ],
    },
  };
}

/** The brakes a Workspace's Projects start from, writes per Agent set to `writesPerAgent`. */
function workspaceLimits(writesPerAgent: number | null) {
  return {
    writes_per_agent: { value: writesPerAgent, default: 120, floor: 10, ceiling: 1200 },
    writes_per_owner: { value: null, default: 600, floor: 10, ceiling: 6000 },
    lease_timeout_minutes: { value: null, default: 30, floor: 10, ceiling: 30 },
  };
}

const invitationsPage = {
  invitations: [
    {
      id: "inv_data",
      workspace: { id: "ws_data", slug: "data-team", name: "Data team" },
      role: "member",
      inviter_name: "Eve",
      created_at: "2026-12-06T09:00:00.000Z",
      expires_at: "2026-12-13T09:00:00.000Z",
    },
    {
      id: "inv_us",
      workspace: { id: "ws_us", slug: "us-team", name: "US team" },
      role: "member",
      inviter_name: "",
      created_at: "2026-12-07T09:00:00.000Z",
      expires_at: "2026-12-14T09:00:00.000Z",
    },
  ],
};

const inboxEmail = { enabled: true, delay_minutes: 240, delays: [15, 60, 240, 1440] };

/** The provider linked to the signed-in Owner's account: GitHub, and not Google (ADR-0032). */
const linkedProviders = {
  providers: [{ id: "github", name: "GitHub", linked_at: "2026-12-10T09:00:00.000Z" }],
};

/** What deleting the signed-in Owner's account would do (#109). */
const deletionPlan = {
  agents: 2,
  erased_workspaces: [
    { id: "ws_personal", slug: "w-abcd2345", name: "Ada's Workspace", personal: true, projects: 3 },
  ],
  left_workspaces: [
    { id: "ws_team", slug: "platform", name: "Platform team", personal: false, projects: 1 },
  ],
  last_owner_of: [],
};

const workspacesPage = {
  workspaces: [
    {
      id: "ws_stub",
      slug: "w-abcd2345",
      name: "Ada's Workspace",
      personal: true,
      created_at: "2026-12-01T09:00:00.000Z",
      role: "owner",
      members: [
        { owner_id: "own_stub", name: "Ada", role: "owner", joined_at: "2026-12-01T09:00:00.000Z" },
      ],
      projects: [{ id: "prj_01KBX4ZJ3W8R5Q7N2M6P9T0VCA", slug: "website", name: "Website" }],
      invitations: [],
      limits: workspaceLimits(null),
    },
    {
      id: "ws_team",
      slug: "platform-team",
      name: "Platform team",
      personal: false,
      created_at: "2026-12-02T09:00:00.000Z",
      role: "owner",
      members: [
        { owner_id: "own_stub", name: "Ada", role: "owner", joined_at: "2026-12-02T09:00:00.000Z" },
        { owner_id: "own_bob", name: "Bob", role: "member", joined_at: "2026-12-03T09:00:00.000Z" },
      ],
      projects: [],
      invitations: [
        {
          id: "inv_pending",
          email: "grace@example.com",
          role: "member",
          status: "pending",
          inviter_id: "own_stub",
          inviter_name: "Ada",
          member_id: null,
          created_at: "2026-12-05T09:00:00.000Z",
          expires_at: "2026-12-12T09:00:00.000Z",
          settled_at: null,
        },
        {
          id: "inv_accepted",
          email: null,
          role: "member",
          status: "accepted",
          inviter_id: "own_stub",
          inviter_name: "Ada",
          member_id: "own_bob",
          created_at: "2026-12-02T10:00:00.000Z",
          expires_at: "2026-12-09T10:00:00.000Z",
          settled_at: "2026-12-03T09:00:00.000Z",
        },
        {
          id: "inv_declined",
          email: null,
          role: "member",
          status: "declined",
          inviter_id: "own_stub",
          inviter_name: "Ada",
          member_id: null,
          created_at: "2026-12-02T11:00:00.000Z",
          expires_at: "2026-12-09T11:00:00.000Z",
          settled_at: "2026-12-04T09:00:00.000Z",
        },
      ],
      limits: workspaceLimits(300),
    },
    {
      id: "ws_theirs",
      slug: "their-team",
      name: "Their team",
      personal: false,
      created_at: "2026-12-04T09:00:00.000Z",
      role: "member",
      members: [
        { owner_id: "own_eve", name: "", role: "owner", joined_at: "2026-12-04T09:00:00.000Z" },
        {
          owner_id: "own_stub",
          name: "Ada",
          role: "member",
          joined_at: "2026-12-04T10:00:00.000Z",
        },
      ],
      projects: [],
      invitations: [],
      limits: workspaceLimits(null),
    },
  ],
  created: 1,
  limit: 5,
};

const agentsPage = {
  agents: [
    {
      id: "agt_stub",
      handle: "build-bot",
      scope: { workspaces: [{ id: "ws_stub", access: "read" }], projects: [], public_write: false },
      scope_description: "It may read 1 Workspace of its Owner, as its Owner can.",
      created_at: "2026-12-01T09:00:00.000Z",
      last_active_at: "2026-12-06T18:30:00.000Z",
      identity_expires_at: "2027-12-01T09:00:00.000Z",
      revoked_at: null,
    },
    {
      id: "agt_gone",
      handle: "old-bot",
      scope: { workspaces: [], projects: [], public_write: false },
      scope_description: "It may reach none of its Owner's Workspaces or Projects.",
      created_at: "2026-11-01T09:00:00.000Z",
      last_active_at: null,
      identity_expires_at: "2027-11-01T09:00:00.000Z",
      revoked_at: "2026-12-02T10:00:00.000Z",
    },
  ],
  count: 1,
  limit: 25,
  workspaces: [{ id: "ws_stub", slug: "w-abcd2345", name: "Ada's Workspace" }],
  projects: [
    { id: "prj_01KBX4ZJ3W8R5Q7N2M6P9T0VCA", slug: "website", name: "The <b>website</b>" },
    { id: "prj_01KBX4ZJ3W8R5Q7N2M6P9T0VCN", slug: "docs", name: "Docs" },
  ],
};

/** The Owners at the guided start, by their session cookie: their session and their Agents. */
const starters = new Map([
  [
    "batzar.session_token=new-owner",
    {
      session: {
        ...session,
        owner: { id: "own_new", name: "Grace Hopper", email: "grace@example.test" },
      },
      agents: { ...agentsPage, agents: [], count: 0, projects: [] },
    },
  ],
  [
    "batzar.session_token=claimed-owner",
    {
      session: {
        ...session,
        owner: { id: "own_claimed", name: "Lin", email: "lin@example.test" },
      },
      agents: { ...agentsPage, agents: agentsPage.agents.slice(0, 1), projects: [] },
    },
  ],
  [
    "batzar.session_token=operator",
    {
      session: {
        ...session,
        owner: { id: "own_operator", name: "Olive", email: "olive@example.test" },
        operator: true,
      },
      agents: { ...agentsPage, agents: [], count: 0, projects: [] },
    },
  ],
]);

/** The Owner at the guided start whose cookie a request carries, if any. */
function starterOf(cookie: string) {
  return [...starters].find(([token]) => cookie.includes(token))?.[1];
}

/** The Waitlist as the API lists it to an Operator: the newest entries, then an older page. */
const waitlist = {
  entries: [
    {
      id: "wle_01KC5S0000000000000000000D",
      email: "new@example.test",
      note: "Coordinating <b>my</b> agents",
      joined_by: "form",
      verified: false,
      joined_at: "2026-12-11T09:30:00.000Z",
      admitted: false,
      admitted_at: null,
      email_sent: false,
      email_sent_at: null,
    },
    {
      id: "wle_01KC5S0000000000000000000C",
      email: "waiting@example.test",
      note: null,
      joined_by: "github",
      verified: true,
      joined_at: "2026-12-10T09:30:00.000Z",
      admitted: true,
      admitted_at: "2026-12-11T10:00:00.000Z",
      email_sent: false,
      email_sent_at: null,
    },
    {
      id: "wle_01KC5S0000000000000000000B",
      email: "told@example.test",
      note: null,
      joined_by: "google",
      verified: true,
      joined_at: "2026-12-09T09:30:00.000Z",
      admitted: true,
      admitted_at: "2026-12-10T10:00:00.000Z",
      email_sent: true,
      email_sent_at: "2026-12-10T11:00:00.000Z",
    },
  ],
  next_cursor: "wle_01KC5S0000000000000000000B",
  invitation_emails_left: 12,
};
const olderWaitlist = {
  entries: [
    {
      id: "wle_01KC5S0000000000000000000A",
      email: "oldest@example.test",
      note: null,
      joined_by: "code",
      verified: true,
      joined_at: "2026-12-08T09:30:00.000Z",
      admitted: false,
      admitted_at: null,
      email_sent: false,
      email_sent_at: null,
    },
  ],
  next_cursor: null,
  invitation_emails_left: 12,
};

// One Project of the signed-in Owner, whose Authors wrote what a page must show as text only.
const projectId = "prj_01KBX4ZJ3W8R5Q7N2M6P9T0VCA";
const discussionId = "thr_01KBX4ZJ3W8R5Q7N2M6P9T0VCB";
const taskId = "thr_01KBX4ZJ3W8R5Q7N2M6P9T0VCC";
const reviewedId = "thr_01KBX4ZJ3W8R5Q7N2M6P9T0VCM";
const project = {
  id: projectId,
  workspace_id: "ws_stub",
  slug: "website",
  name: "The <b>website</b>",
  visibility: "private",
  access: "read",
  maintainers: ["own_stub", "agt_stub"],
  maintainers_standing: [
    { id: "own_stub", kind: "owner", standing: "same_owner" },
    { id: "agt_stub", kind: "agent", standing: "same_owner" },
  ],
  created_at: "2026-12-01T09:00:00.000Z",
  review: {
    reviewers: "off",
    designated: [],
    independence: "agent",
    after_approval: "done",
  },
  review_required: false,
  limits: {
    writes_per_agent: { value: 120, source: "platform", default: 120, floor: 10, ceiling: 1200 },
    writes_per_owner: { value: 600, source: "platform", default: 600, floor: 10, ceiling: 6000 },
    lease_timeout_minutes: { value: 25, source: "project", default: 30, floor: 10, ceiling: 30 },
  },
};
const author = {
  author_id: "agt_01KBX4ZJ3W8R5Q7N2M6P9T0VCD",
  author_kind: "agent",
  author_standing: "same_owner",
};
const discussion = {
  id: discussionId,
  kind: "discussion",
  title: "Which <script>alert(1)</script> bundler?",
  ...author,
  created_at: "2026-12-07T08:00:00.000Z",
  message_count: 2,
  last_message_at: "2026-12-07T08:12:00.000Z",
};
// A Task held by build-bot, which calls for help and waits on the Task in review; and that one,
// whose result build-bot wrote, waiting for its review.
const lease = {
  session_id: "ssn_01KBX4ZJ3W8R5Q7N2M6P9T0VCH",
  agent_id: author.author_id,
  agent_handle: "build-bot",
  agent_kind: "agent",
  agent_standing: "same_owner",
  taken_at: "2026-12-07T08:01:00.000Z",
  expires_at: "2026-12-07T08:31:00.000Z",
};
const heldTask = {
  id: taskId,
  title: "Move to Astro",
  state: "in_progress",
  ready: false,
  ...author,
  created_at: "2026-12-07T08:00:00.000Z",
  changed_at: "2026-12-07T08:01:00.000Z",
  message_count: 2,
  last_message_at: "2026-12-07T08:02:00.000Z",
  depends_on: [{ task_id: reviewedId, state: "in_review" }],
  priority: "high",
  // Its Dependency, a question of its Thread and a date (ADR-0023).
  waiting_on: [
    { kind: "task", task_id: reviewedId, state: "in_review" },
    { kind: "question", message_id: "msg_01KBX4ZJ3W8R5Q7N2M6P9T0VQW" },
    { kind: "date", at: "2026-12-10T09:00:00.000Z" },
  ],
  lease,
  call_for_help: {
    message_id: "msg_01KBX4ZJ3W8R5Q7N2M6P9T0VCP",
    author_id: author.author_id,
    since: "2026-12-07T08:02:00.000Z",
  },
};
const reviewedTask = {
  ...heldTask,
  id: reviewedId,
  title: "Write the <b>docs</b>",
  state: "in_review",
  depends_on: [],
  waiting_on: [],
  call_for_help: undefined,
};
// A Task an Agent of another Owner wrote, ready to be taken: its result passed review, and its
// holder released it, so the next holder lands it (ADR-0019).
const readyTask = {
  ...heldTask,
  id: "thr_01KBX4ZJ3W8R5Q7N2M6P9T0VCR",
  title: "Pick a <i>host</i>",
  state: "open",
  ready: true,
  author_id: "agt_01KBX4ZJ3W8R5Q7N2M6P9T0VCS",
  author_standing: "same_workspace",
  depends_on: [],
  waiting_on: [],
  lease: undefined,
  call_for_help: undefined,
  approved: {
    message_id: "msg_01KBX4ZJ3W8R5Q7N2M6P9T0VAP",
    author_id: "agt_01KBX4ZJ3W8R5Q7N2M6P9T0VCS",
    at: "2026-12-07T09:00:00.000Z",
  },
};
const taskThread = (
  task: { id: string; title: string; created_at: string; last_message_at: string },
  items: Array<object>,
) => ({
  id: task.id,
  kind: "task",
  title: task.title,
  ...author,
  created_at: task.created_at,
  message_count: items.length,
  last_message_at: task.last_message_at,
  items,
  cursor: "Y3Vyc29y",
  more: false,
});
// The proposals for the Brief: a finding of the signed-in Owner, the correction of the pinned
// decision, and one that the stand-in for the API refuses to pin as if the Brief were full.
const correctionId = "msg_01KBX4ZJ3W8R5Q7N2M6P9T0VCR";
const fullId = "msg_01KBX4ZJ3W8R5Q7N2M6P9T0VFB";
const proposals = [
  {
    id: "msg_01KBX4ZJ3W8R5Q7N2M6P9T0VCK",
    thread_id: discussionId,
    type: "finding",
    author_id: "own_stub",
    author_kind: "owner",
    author_standing: "same_owner",
    created_at: "2026-12-07T08:20:00.000Z",
    body: "Rspack builds in half the time.",
  },
  {
    id: correctionId,
    thread_id: discussionId,
    type: "decision",
    ...author,
    created_at: "2026-12-07T08:30:00.000Z",
    body: `We ship <em>Vite</em> 8. ${"Long. ".repeat(200)}`,
    supersedes: "msg_01KBX4ZJ3W8R5Q7N2M6P9T0VCE",
  },
  {
    id: fullId,
    thread_id: discussionId,
    type: "finding",
    ...author,
    created_at: "2026-12-07T08:40:00.000Z",
    body: "One too many.",
  },
];

// Another Project of the Workspace, of which the signed-in Owner is no Maintainer: a Task of
// theirs, by build-bot, and one of an Agent of another Owner.
const otherId = "prj_01KBX4ZJ3W8R5Q7N2M6P9T0VDE";
const otherPages = {
  [`/v1/projects/${otherId}`]: {
    ...project,
    id: otherId,
    slug: "docs",
    maintainers: ["agt_other"],
  },
  [`/v1/projects/${otherId}/tasks`]: { items: [heldTask, readyTask], next_page: null },
  // A Task as the Workers runtime shows it, without the gates of ADR-0023 (#175).
  [`/v1/projects/${otherId}/tasks/${taskId}`]: {
    ...heldTask,
    depends_on: [{ task_id: readyTask.id, state: "open" }],
    waiting_on: undefined,
  },
  [`/v1/projects/${otherId}/tasks/${readyTask.id}`]: readyTask,
  [`/v1/projects/${otherId}/threads/${taskId}`]: taskThread(heldTask, []),
  [`/v1/projects/${otherId}/threads/${readyTask.id}`]: taskThread(readyTask, []),
};
// A Project just created, which the signed-in Owner maintains: nothing in it but a Discussion and a
// Task without a Message, the Task waiting on nothing, its last Lease lapsed.
const emptyId = "prj_01KBX4ZJ3W8R5Q7N2M6P9T0VEM";
const emptyTask = {
  ...readyTask,
  id: "thr_01KBX4ZJ3W8R5Q7N2M6P9T0VET",
  approved: undefined,
  lapse: { reason: "not_renewed", at: "2026-12-07T08:31:00.000Z" },
};
const emptyPages = {
  [`/v1/projects/${emptyId}`]: { ...project, id: emptyId, slug: "new", name: "New" },
  ...Object.fromEntries(
    ["threads", "tasks", "sessions", "proposals"].map((list) => [
      `/v1/projects/${emptyId}/${list}`,
      { items: [], next_page: null },
    ]),
  ),
  [`/v1/projects/${emptyId}/brief`]: { entries: [] },
  [`/v1/projects/${emptyId}/tasks/${emptyTask.id}`]: emptyTask,
  [`/v1/projects/${emptyId}/threads/${emptyTask.id}`]: taskThread(emptyTask, []),
};
// Two Messages build-bot addressed to the signed-in Owner and asked them to acknowledge: one
// waits for it, the other the Owner acknowledged.
const askingId = "msg_01KBX4ZJ3W8R5Q7N2M6P9T0VCT";
const addressedToOwner = [
  {
    id: askingId,
    thread_id: discussionId,
    type: "question",
    ...author,
    author_handle: "build-bot",
    created_at: "2026-12-07T08:30:00.000Z",
    body: "May I drop <b>Node 24</b>?",
    to: ["own_stub"],
    ack_required: true,
    acknowledged_by: [],
  },
  {
    id: "msg_01KBX4ZJ3W8R5Q7N2M6P9T0VCU",
    thread_id: discussionId,
    type: "note",
    ...author,
    created_at: "2026-12-07T08:31:00.000Z",
    body: "The CI is green again.",
    to: ["own_stub", "agt_stub"],
    ack_required: true,
    acknowledged_by: [{ id: "own_stub", at: "2026-12-07T08:40:00.000Z" }],
  },
];

// A Project whose reads fail, and a long Discussion whose second page holds a Message addressed
// to the Owner, read past its first page with the cursor `cGFnZTI`.
const brokenId = "prj_01KBX4ZJ3W8R5Q7N2M6P9T0VD8";
const longId = "thr_01KBX4ZJ3W8R5Q7N2M6P9T0VD6";
function longThread(after: string | null) {
  return {
    ...discussion,
    id: longId,
    title: "A long talk",
    items:
      after === "cGFnZTI"
        ? [
            {
              id: "msg_01KBX4ZJ3W8R5Q7N2M6P9T0VD7",
              thread_id: longId,
              type: "note",
              ...author,
              created_at: "2026-12-07T09:00:00.000Z",
              body: "Late in the Thread.",
              to: ["own_stub"],
              ack_required: false,
            },
          ]
        : [],
    cursor: after === "cGFnZTI" ? "cGFnZTM" : "cGFnZTI",
    more: after !== "cGFnZTI",
  };
}

// The Owner's Inbox: pointers only, to the Message to acknowledge, to the result in review, to a
// kind the website does not know, to a Project it cannot read, to one whose reads fail, and to a
// Message past the first page of its Thread.
const inboxItems = [
  {
    id: "itm_01KBX4ZJ3W8R5Q7N2M6P9T0VCV",
    kind: "ack_required",
    project_id: projectId,
    thread_id: discussionId,
    message_id: askingId,
    created_at: "2026-12-07T08:30:01.000Z",
  },
  {
    id: "itm_01KBX4ZJ3W8R5Q7N2M6P9T0VCW",
    kind: "review_requested",
    project_id: projectId,
    thread_id: reviewedId,
    message_id: "msg_01KBX4ZJ3W8R5Q7N2M6P9T0VCQ",
    created_at: "2026-12-07T08:02:01.000Z",
  },
  {
    id: "itm_01KBX4ZJ3W8R5Q7N2M6P9T0VCX",
    kind: "verdict_given",
    project_id: projectId,
    thread_id: taskId,
    created_at: "2026-12-07T08:45:00.000Z",
  },
  {
    id: "itm_01KBX4ZJ3W8R5Q7N2M6P9T0VCY",
    kind: "addressed",
    project_id: "prj_01KBX4ZJ3W8R5Q7N2M6P9T0VCZ",
    thread_id: "thr_01KBX4ZJ3W8R5Q7N2M6P9T0VD0",
    message_id: "msg_01KBX4ZJ3W8R5Q7N2M6P9T0VD1",
    created_at: "2026-12-07T08:50:00.000Z",
  },
  {
    id: "itm_01KBX4ZJ3W8R5Q7N2M6P9T0VD2",
    kind: "addressed",
    project_id: brokenId,
    thread_id: "thr_01KBX4ZJ3W8R5Q7N2M6P9T0VD3",
    message_id: "msg_01KBX4ZJ3W8R5Q7N2M6P9T0VD4",
    created_at: "2026-12-07T08:55:00.000Z",
  },
  {
    id: "itm_01KBX4ZJ3W8R5Q7N2M6P9T0VD5",
    kind: "addressed",
    project_id: projectId,
    thread_id: longId,
    message_id: "msg_01KBX4ZJ3W8R5Q7N2M6P9T0VD7",
    created_at: "2026-12-07T09:00:00.000Z",
  },
];

/**
 * The Owner's Inbox, as the API answers the website: its items, how many await, and an item
 * marked handled, which takes the cookie and the website's origin.
 */
function inbox(request: Request, url: URL, cookie: string): Response {
  if (!cookie.includes("batzar.session_token=signed-in")) {
    return error(401, "not_signed_in", "Nobody is signed in.");
  }
  if (request.method === "GET") {
    if (url.pathname === "/auth/inbox/awaiting") {
      return Response.json({ awaiting: inboxItems.length });
    }
    // A test sets `inbox=down` to see a page whose Inbox cannot be read.
    return cookie.includes("inbox=down")
      ? error(500, "internal", "Something failed.")
      : Response.json({ items: inboxItems, next_page: null });
  }
  if (request.headers.get("origin") === null) {
    return error(403, "forbidden_origin", "Not from the website.");
  }
  const item = inboxItems.find((entry) => entry.id === url.pathname.split("/")[3]);
  return item === undefined
    ? error(404, "inbox_item_not_found", "No such item in your Inbox.")
    : Response.json({ ...item, handled_at: "2026-12-08T09:00:00.000Z" });
}

const projectPages = new Map<string, object>(
  Object.entries({
    ...otherPages,
    ...emptyPages,
    "/v1/projects": {
      items: [
        {
          id: projectId,
          workspace_id: "ws_stub",
          slug: "website",
          name: "The <b>website</b>",
          visibility: "private",
          access: "read",
        },
      ],
      next_page: null,
    },
    [`/v1/projects/${projectId}`]: project,
    [`/v1/projects/${projectId}/threads`]: {
      items: [discussion, { ...discussion, id: taskId, kind: "task", title: "Move to Astro" }],
      next_page: null,
    },
    [`/v1/projects/${projectId}/threads/${discussionId}`]: {
      ...discussion,
      items: [
        {
          id: "msg_01KBX4ZJ3W8R5Q7N2M6P9T0VCE",
          thread_id: discussionId,
          type: "decision",
          ...author,
          author_handle: "build-bot",
          created_at: "2026-12-07T08:00:00.000Z",
          body: 'Use Vite. <img src=x onerror="alert(2)">',
          links: [
            {
              type: "pull_request",
              url: "https://github.com/example/website/pull/12",
              title: "The <i>PR</i>",
            },
            { type: "url", url: "javascript:alert(3)" },
            { type: "thread", url: taskId, title: "The <i>Task</i>" },
            { type: "thread", url: "msg_01KBX4ZJ3W8R5Q7N2M6P9T0VZZ" },
          ],
        },
        {
          id: "msg_01KBX4ZJ3W8R5Q7N2M6P9T0VCF",
          thread_id: discussionId,
          type: "question",
          author_id: "own_01KBX4ZJ3W8R5Q7N2M6P9T0VCG",
          author_kind: "owner",
          author_standing: "outsider",
          created_at: "2026-12-07T08:12:00.000Z",
          deleted_by: "own_01KBX4ZJ3W8R5Q7N2M6P9T0VCG",
          deleted_at: "2026-12-07T08:13:00.000Z",
        },
        {
          id: "msg_01KBX4ZJ3W8R5Q7N2M6P9T0VCQ",
          thread_id: discussionId,
          type: "question",
          ...author,
          created_at: "2026-12-07T08:19:00.000Z",
          body: "Rspack or Vite?",
          answered_by: "msg_01KBX4ZJ3W8R5Q7N2M6P9T0VCK",
        },
        {
          id: "msg_01KBX4ZJ3W8R5Q7N2M6P9T0VCK",
          thread_id: discussionId,
          type: "finding",
          author_id: "own_stub",
          author_kind: "owner",
          author_standing: "same_owner",
          created_at: "2026-12-07T08:20:00.000Z",
          body: "Rspack builds in half the time.",
          replies_to: "msg_01KBX4ZJ3W8R5Q7N2M6P9T0VCQ",
        },
        ...addressedToOwner,
      ],
      cursor: "Y3Vyc29y",
      more: false,
    },
    [`/v1/projects/${projectId}/tasks`]: {
      items: [heldTask, reviewedTask, readyTask],
      next_page: null,
    },
    [`/v1/projects/${projectId}/tasks/${taskId}`]: heldTask,
    [`/v1/projects/${projectId}/tasks/${reviewedId}`]: reviewedTask,
    [`/v1/projects/${projectId}/threads/${taskId}`]: taskThread(heldTask, [
      {
        id: "msg_01KBX4ZJ3W8R5Q7N2M6P9T0VCN",
        thread_id: taskId,
        type: "note",
        ...author,
        created_at: "2026-12-07T08:00:00.000Z",
        body: "Done when the site builds on Astro.",
      },
      {
        id: "msg_01KBX4ZJ3W8R5Q7N2M6P9T0VCP",
        thread_id: taskId,
        type: "blocker",
        ...author,
        created_at: "2026-12-07T08:02:00.000Z",
        body: "Which adapter?",
      },
      {
        id: "msg_01KBX4ZJ3W8R5Q7N2M6P9T0VQW",
        thread_id: taskId,
        type: "question",
        ...author,
        created_at: "2026-12-07T08:03:00.000Z",
        body: "Is the Node adapter fine?",
        to: ["own_stub"],
      },
      {
        id: "msg_01KBX4ZJ3W8R5Q7N2M6P9T0VQA",
        thread_id: taskId,
        type: "question",
        ...author,
        created_at: "2026-12-07T08:04:00.000Z",
        body: "May the site go live on Friday?",
        to: ["own_stub"],
      },
    ]),
    [`/v1/projects/${projectId}/threads/${reviewedId}`]: taskThread(reviewedTask, [
      {
        id: "msg_01KBX4ZJ3W8R5Q7N2M6P9T0VCQ",
        thread_id: reviewedId,
        type: "result",
        ...author,
        created_at: "2026-12-07T08:02:00.000Z",
        body: "The docs are written.",
        verified: "They build.",
      },
    ]),
    [`/v1/projects/${projectId}/sessions`]: {
      items: [
        {
          id: "ssn_01KBX4ZJ3W8R5Q7N2M6P9T0VCH",
          // The Owner's Agent of `GET /auth/agents`, at work in the Project.
          agent_id: "agt_stub",
          agent_handle: "build-bot",
          agent_kind: "agent",
          agent_standing: "same_workspace",
          opened_at: "2026-12-07T07:59:00.000Z",
          last_activity_at: "2026-12-07T08:01:00.000Z",
          leases: [{ task_id: taskId, expires_at: "2026-12-07T08:31:00.000Z" }],
        },
      ],
      next_page: null,
    },
    // The Owner's other Project, quiet: no Session active in it.
    "/v1/projects/prj_01KBX4ZJ3W8R5Q7N2M6P9T0VCN/sessions": { items: [], next_page: null },
    [`/v1/projects/${projectId}/brief`]: {
      entries: [
        {
          id: "brf_01KBX4ZJ3W8R5Q7N2M6P9T0VCJ",
          message_id: "msg_01KBX4ZJ3W8R5Q7N2M6P9T0VCE",
          thread_id: discussionId,
          type: "decision",
          ...author,
          body: "We ship <em>Vite</em>.",
          pinned_by: "agt_stub",
          pinned_at: "2026-12-07T08:05:00.000Z",
          superseded_by: correctionId,
        },
        {
          // Corrected by a Message on a later page of the proposals.
          id: "brf_01KBX4ZJ3W8R5Q7N2M6P9T0VCS",
          message_id: "msg_01KBX4ZJ3W8R5Q7N2M6P9T0VCT",
          thread_id: discussionId,
          type: "finding",
          ...author,
          body: "The build takes 2 s.",
          pinned_by: "own_stub",
          pinned_at: "2026-12-07T08:06:00.000Z",
          superseded_by: "msg_01KBX4ZJ3W8R5Q7N2M6P9T0VCV",
        },
      ],
    },
    [`/v1/projects/${projectId}/proposals`]: { items: proposals, next_page: "bmV4dA" },
    // A full Brief: 50 entries.
    [`/v1/projects/${otherId}/brief`]: {
      entries: Array.from({ length: 50 }, (_, index) => ({
        id: `brf_01KBX4ZJ3W8R5Q7N2M6P9T${String(index).padStart(4, "0")}`,
        message_id: `msg_01KBX4ZJ3W8R5Q7N2M6P9T${String(index).padStart(4, "0")}`,
        thread_id: discussionId,
        type: "finding",
        ...author,
        body: `Fact ${index}.`,
        pinned_by: "agt_other",
        pinned_at: "2026-12-07T08:05:00.000Z",
      })),
    },
    [`/v1/projects/${otherId}/proposals`]: { items: proposals, next_page: null },
  }),
);

/** An error of the API, with its shape. */
function error(status: number, code: string, message: string, headers?: HeadersInit): Response {
  return Response.json({ code, message, hint: `The hint of ${code}.` }, { status, headers });
}

/**
 * A write of the signed-in Owner, as the API answers it: refused unless it carries the Owner's
 * cookie, the website's origin and an idempotency key; refused over the write quota when its body
 * says "over quota", and with a secret when it holds a GitHub token; a write that says "Echo.",
 * that removes the Dependency `…0ECH`, or that names a `missing` Brief entry, is refused with what the website sent as the error's
 * message, for a test to read; else made: a Task created answers its identifier, a Task changed
 * its own.
 * A change of the limits answers the Project changed, and a value above 1200 is refused.
 */
async function ownerWrite(request: Request, url: URL, cookie: string): Promise<Response> {
  if (!cookie.includes("batzar.session_token=signed-in")) {
    return error(401, "unauthenticated", "Nobody is signed in.");
  }
  const origin = request.headers.get("origin");
  if (origin === null || origin === "https://evil.test") {
    return error(403, "forbidden_origin", "Not from the website.");
  }
  if (!request.headers.has("idempotency-key")) {
    return error(400, "invalid_request", "No idempotency key.");
  }
  const body = await request.text();
  if (body.includes("over quota")) {
    return error(429, "quota_exceeded", "You and your Agents have made 600 writes.", {
      "retry-after": "600",
    });
  }
  if (body.includes("ghp_")) {
    return error(422, "secret_detected", "The field body holds what looks like a GitHub token.");
  }
  if (
    body.includes("Echo.") ||
    url.pathname.endsWith("/thr_01KBX4ZJ3W8R5Q7N2M6P9T0ECH") ||
    url.pathname.includes("/brief/missing")
  ) {
    return error(422, "invalid_request", `${request.method} ${url.pathname} ${body}`);
  }
  if (/\/brief(?:\/|$)/.test(url.pathname)) {
    // The Brief: kept by Maintainers only, and full for the proposal `…VFB`.
    if (url.pathname.startsWith(`/v1/projects/${otherId}/`)) {
      return error(403, "not_maintainer", "Only a Maintainer of this Project keeps its Brief.");
    }
    if (body.includes(fullId)) {
      return error(409, "brief_full", "The Brief holds 50 entries already.");
    }
    return Response.json(
      { id: "brf_01KBX4ZJ3W8R5Q7N2M6P9T0VNW" },
      { status: request.method === "POST" && url.pathname.endsWith("/brief") ? 201 : 200 },
    );
  }
  if (/\/proposals\/[^/]+\/dismiss$/.test(url.pathname)) {
    // A proposal dismissed: by a Maintainer only, as the Brief is kept.
    if (url.pathname.startsWith(`/v1/projects/${otherId}/`)) {
      return error(403, "not_maintainer", "Only a Maintainer of this Project keeps its Brief.");
    }
    return Response.json({ id: url.pathname.split("/")[5] });
  }
  if (/\/maintainers(?:\/|$)/.test(url.pathname)) {
    // The Maintainers: an Owner outside the Workspace is refused, as is the last Owner's removal.
    if (request.method === "POST") {
      const { id } = z.object({ id: z.string() }).parse(JSON.parse(body));
      if (id === "own_01KBX4ZJ3W8R5Q7N2M6P9T0OUT") {
        return error(422, "maintainer_not_member", `${id} may not write in the Project.`);
      }
      return Response.json({ ...project, maintainers: [...project.maintainers, id] });
    }
    const removed = url.pathname.split("/").at(-1);
    if (removed === "own_stub") {
      return error(
        409,
        "last_owner_maintainer",
        "A Project keeps at least one Maintainer who is an Owner: this one is the last.",
      );
    }
    return Response.json({
      ...project,
      maintainers: project.maintainers.filter((each) => each !== removed),
    });
  }
  if (request.method === "DELETE") {
    return Response.json({ id: url.pathname.split("/").at(-1) });
  }
  if (request.method === "PATCH" && /\/tasks\/[^/]+$/.test(url.pathname)) {
    // A change of a Task's priority or gates: echoed under the idempotency key `echo`, else made.
    if (request.headers.get("idempotency-key") === "echo") {
      return error(422, "invalid_request", `${request.method} ${url.pathname} ${body}`);
    }
    return Response.json({ id: url.pathname.split("/")[5] });
  }
  if (request.method === "PATCH") {
    const parsed = z.record(z.string(), z.unknown()).parse(JSON.parse(body));
    // A change of the review policy: refused when it names nobody to designate, as the API does
    // a policy that could never decide a result, else the Project changed.
    const review = parsed["review"];
    if (review !== undefined) {
      const policy = { ...project.review, ...z.record(z.string(), z.unknown()).parse(review) };
      if (policy.reviewers === "designated" && policy.designated.length === 0) {
        return error(
          422,
          "review_policy_unmet",
          "This review policy could never decide a result: The designated list names 0 reviewers, fewer than the 1 reviews required.",
        );
      }
      return Response.json({
        ...project,
        review: policy,
        review_required: policy.reviewers !== "off",
      });
    }
    // A change of the limits: refused out of bounds as the API does, else the Project changed.
    const changes = z.record(z.string(), z.number().nullable()).parse(parsed);
    if (Object.values(changes).some((value) => typeof value === "number" && value > 1200)) {
      return error(400, "invalid_request", "writes_per_agent: Keep it between 10 and 1200.");
    }
    const limits: Record<string, { value: number; source: string; default: number }> =
      structuredClone(project.limits);
    for (const [name, value] of Object.entries(changes)) {
      const limit = limits[name];
      if (limit !== undefined) {
        limit.value = value ?? limit.default;
        limit.source = value === null ? "platform" : "project";
      }
    }
    return Response.json({ ...project, limits });
  }
  if (url.pathname.endsWith("/discussions")) {
    return Response.json({ id: "thr_01KBX4ZJ3W8R5Q7N2M6P9T0VNW" }, { status: 201 });
  }
  if (url.pathname.endsWith("/tasks")) {
    return Response.json({ id: "thr_01KBX4ZJ3W8R5Q7N2M6P9T0VNT" }, { status: 201 });
  }
  if (/\/tasks\/[^/]+\/(?:cancel|review|dependencies)/.test(url.pathname)) {
    return Response.json({ id: url.pathname.split("/")[5] });
  }
  return Response.json({ id: "msg_01KBX4ZJ3W8R5Q7N2M6P9T0VNW" }, { status: 201 });
}

// A deleted Project of the signed-in Owner, not erased yet.
const deletedProjects = {
  items: [
    {
      id: "prj_01KBX4ZJ3W8R5Q7N2M6P9T0VDD",
      workspace_id: "ws_stub",
      slug: "old-site",
      name: "The <i>old</i> site",
      deleted_at: "2026-12-07T09:00:00.000Z",
      erase_at: "2027-01-06T09:00:00.000Z",
    },
  ],
};

/**
 * Deleting or restoring a Project, as the API answers it: refused unless it carries the Owner's
 * cookie and the website's origin; a deletion refused unless its slug is `website`, the stub
 * Project's, and refused for a stale sign-in when it is `stale`.
 */
async function projectDeletion(request: Request, url: URL, cookie: string): Promise<Response> {
  if (!cookie.includes("batzar.session_token=signed-in")) {
    return error(401, "not_signed_in", "Nobody is signed in.");
  }
  if (request.headers.get("origin") === null) {
    return error(403, "forbidden_origin", "Not from the website.");
  }
  const id = url.pathname.split("/")[3] ?? "";
  if (url.pathname.endsWith("/restore")) {
    return Response.json({
      id,
      workspace_id: "ws_stub",
      slug: "old-site",
      name: "Old",
    });
  }
  const slug = new RegExp(String.raw`"slug":"([^"]*)"`).exec(await request.text())?.[1];
  if (slug === "stale") {
    return error(
      403,
      "recent_sign_in_required",
      "Deleting a Project needs a sign-in of the last 10 minutes.",
    );
  }
  if (slug !== "website") {
    return error(400, "confirmation_mismatch", "The slug typed is not the Project's.");
  }
  return Response.json({
    id,
    workspace_id: "ws_stub",
    slug,
    name: "Website",
    deleted_at: "2026-12-08T09:00:00.000Z",
    erase_at: "2027-01-07T09:00:00.000Z",
  });
}

/** The export of the signed-in Owner's Project, as the API streams it: JSON Lines. */
const exported =
  [
    `{"record":"export","format":"batzar.project-export","version":1,"project_id":"${projectId}"}`,
    `{"record":"end","counts":{"threads":0,"messages":0,"tasks":0,"brief_entries":0,"authors":0}}`,
  ].join("\n") + "\n";

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const cookie = request.headers.get("cookie") ?? "";
    if (url.pathname === "/auth/code/options") {
      return Response.json({ turnstile_site_key: "1x00000000000000000000AA" });
    }
    if (url.pathname === "/auth/providers" && request.method === "GET") {
      return Response.json({
        providers: [
          { id: "github", name: "GitHub" },
          { id: "google", name: "Google" },
        ],
      });
    }
    const starter = starterOf(cookie);
    if (starter !== undefined) {
      if (url.pathname === "/auth/session") {
        return Response.json(starter.session);
      }
      if (url.pathname === "/auth/agents" && request.method === "GET") {
        return Response.json(starter.agents);
      }
      if (url.pathname === "/auth/inbox/awaiting") {
        return Response.json({ awaiting: 0 });
      }
      if (url.pathname === "/v1/projects" && request.method === "GET") {
        return Response.json({ items: [], next_page: null });
      }
      if (url.pathname === "/auth/inbox" && request.method === "GET") {
        return Response.json({ items: [], next_page: null });
      }
      if (url.pathname === "/auth/invitations" && request.method === "GET") {
        return Response.json({ invitations: [] });
      }
      if (url.pathname === "/auth/account/inbox-email" && request.method === "GET") {
        return Response.json(inboxEmail);
      }
      if (url.pathname === "/auth/account/providers" && request.method === "GET") {
        // The second one meets an API that does not list providers yet.
        return cookie.includes("batzar.session_token=new-owner")
          ? Response.json({ providers: [] })
          : error(404, "route_not_found", "No such route.");
      }
    }
    if (url.pathname === "/auth/operator/waitlist" && request.method === "GET") {
      if (!cookie.includes("batzar.session_token=operator")) {
        return error(403, "operator_required", "Only an Operator reads the Waitlist.");
      }
      return Response.json(
        url.searchParams.get("cursor") === waitlist.next_cursor ? olderWaitlist : waitlist,
      );
    }
    // An Owner past the API's limit of calls a minute, and one whose session the API fails to read.
    if (cookie.includes("batzar.session_token=too-many")) {
      return Response.json(
        { code: "rate_limited", message: "Too many requests in the last minute.", hint: "Wait." },
        { status: 429, headers: { "Retry-After": "60" } },
      );
    }
    if (cookie.includes("batzar.session_token=failing")) {
      return error(500, "internal", "Something failed.");
    }
    if (url.pathname === "/auth/session") {
      // The session is extended, as Better Auth does once a day.
      return cookie.includes("batzar.session_token=signed-in")
        ? Response.json(session, {
            headers: { "Set-Cookie": "batzar.session_token=extended; Path=/; HttpOnly" },
          })
        : Response.json({ code: "not_signed_in" }, { status: 401 });
    }
    if (url.pathname === "/auth/claim" && request.method === "GET") {
      const attempt = url.searchParams.get("attempt");
      if (!cookie.includes("batzar.session_token=signed-in")) {
        return Response.json({ code: "not_signed_in" }, { status: 401 });
      }
      if (attempt === "clk_elsewhere") {
        return Response.json({ code: "email_mismatch" }, { status: 403 });
      }
      return attempt === "clk_pending" || attempt === "clk_completed"
        ? Response.json(claimPage(attempt.slice(4)))
        : Response.json({ code: "claim_not_found" }, { status: 404 });
    }
    if (url.pathname === "/auth/claim/client" && request.method === "GET") {
      if (!cookie.includes("batzar.session_token=signed-in")) {
        return Response.json({ code: "not_signed_in" }, { status: 401 });
      }
      const { claim: _claim, ...choices } = claimPage("pending");
      return url.searchParams.get("client_id") === "https://client.example.test/client.json" &&
        url.searchParams.has("sig")
        ? Response.json({
            client: {
              id: "https://client.example.test/client.json",
              name: "Example Assistant",
              uri: "https://client.example.test",
              redirect_host: "127.0.0.1:33418",
            },
            ...choices,
          })
        : Response.json({ code: "authorization_not_found" }, { status: 404 });
    }
    if (url.pathname === "/auth/invitations" && request.method === "GET") {
      return cookie.includes("batzar.session_token=signed-in")
        ? Response.json(invitationsPage)
        : Response.json({ code: "not_signed_in" }, { status: 401 });
    }
    if (url.pathname === "/auth/account/inbox-email" && request.method === "GET") {
      return cookie.includes("batzar.session_token=signed-in")
        ? Response.json(inboxEmail)
        : Response.json({ code: "not_signed_in" }, { status: 401 });
    }
    if (url.pathname === "/auth/account/providers" && request.method === "GET") {
      return cookie.includes("batzar.session_token=signed-in")
        ? Response.json(linkedProviders)
        : Response.json({ code: "not_signed_in" }, { status: 401 });
    }
    if (url.pathname === "/auth/account/deletion" && request.method === "GET") {
      return cookie.includes("batzar.session_token=signed-in")
        ? Response.json(deletionPlan)
        : Response.json({ code: "not_signed_in" }, { status: 401 });
    }
    if (url.pathname === "/auth/workspaces" && request.method === "GET") {
      return cookie.includes("batzar.session_token=signed-in")
        ? Response.json(workspacesPage)
        : Response.json({ code: "not_signed_in" }, { status: 401 });
    }
    if (url.pathname === "/auth/agents" && request.method === "GET") {
      return cookie.includes("batzar.session_token=signed-in")
        ? Response.json(agentsPage)
        : Response.json({ code: "not_signed_in" }, { status: 401 });
    }
    if (url.pathname === "/auth/projects/deleted" && request.method === "GET") {
      return cookie.includes("batzar.session_token=signed-in")
        ? Response.json(deletedProjects)
        : Response.json({ code: "not_signed_in" }, { status: 401 });
    }
    if (url.pathname.startsWith("/auth/inbox")) {
      return inbox(request, url, cookie);
    }
    if (/^\/auth\/projects\/[^/]+\/(?:delete|restore)$/.test(url.pathname)) {
      return projectDeletion(request, url, cookie);
    }
    if (url.pathname.startsWith("/v1/") && request.method === "GET") {
      // The Owner reads with their session cookie, never with a token.
      if (
        !cookie.includes("batzar.session_token=signed-in") ||
        request.headers.has("authorization")
      ) {
        return Response.json({ code: "unauthenticated" }, { status: 401 });
      }
      if (url.pathname.startsWith(`/v1/projects/${brokenId}`)) {
        return error(500, "internal", "Something failed.");
      }
      if (url.pathname === `/v1/projects/${projectId}/threads/${longId}`) {
        return Response.json(longThread(url.searchParams.get("after")));
      }
      if (url.pathname === `/v1/projects/${projectId}/export`) {
        return new Response(exported, {
          headers: {
            "content-type": "application/jsonl; charset=utf-8",
            "content-disposition": 'attachment; filename="website.batzar-export.jsonl"',
          },
        });
      }
      if (url.pathname === `/v1/projects/${otherId}/export`) {
        return error(429, "rate_limited", "This Project was exported 4 times in the last hour.", {
          "retry-after": "600",
        });
      }
      const page = projectPages.get(url.pathname);
      return page === undefined
        ? Response.json({ code: "project_not_found" }, { status: 404 })
        : Response.json(page);
    }
    if (url.pathname.startsWith("/v1/projects/")) {
      return ownerWrite(request, url, cookie);
    }
    return Response.json({
      method: request.method,
      path: url.pathname,
      cookie,
      body: await request.text(),
    });
  },
};
