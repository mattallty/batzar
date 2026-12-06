# Pull request review: GitHub

The review of a pull request lives on GitHub as a review whose findings sit on the lines of the diff, each one a thread that the author answers and resolves. Author and reviewer may be the same GitHub account: GitHub then accepts a review of the event `COMMENT` only, which is the one to send; approving, or asking for changes, is for another account.

## Post the review (the reviewer)

Send every finding in one review, so that the pull request shows one review rather than a comment per finding. A review without findings is sent all the same, its body saying so, so that a clean review shows.

1. Write the review as JSON, in a file outside the repository, so that no commit takes it along (`review=$(mktemp)`):

   ```json
   {
     "commit_id": "<head commit of the pull request>",
     "event": "COMMENT",
     "body": "<the summary, then the findings that concern no file of the diff>",
     "comments": [
       { "path": "apps/api/src/example.ts", "line": 42, "side": "RIGHT", "body": "<finding>" },
       {
         "path": "apps/api/src/example.ts",
         "start_line": 40,
         "line": 44,
         "side": "RIGHT",
         "body": "<finding on a range>"
       }
     ]
   }
   ```

   - `commit_id`: `gh pr view <number> --json headRefOid --jq .headRefOid`, read again just before sending, since a push in the meantime moves it.
   - `line` must fall inside a hunk of the diff (`gh pr diff <number>`): with `side: RIGHT`, a line of the file at that commit, for an added or unchanged line; with `side: LEFT`, a line of the file at the base, for a removed one.
   - Every finding gets its own thread: one about a whole file, or about the spec, goes on the changed line it concerns most. Only a finding that concerns no file of the diff, such as a file the pull request should have touched, goes in `body`.
   - Each finding's body says the problem, a concrete failure scenario and its severity (a bug the change introduces, a pre-existing issue, or a nit).

2. Send it: `gh api --method POST repos/{owner}/{repo}/pulls/<number>/reviews --input "$review"`. GitHub refuses the whole review (422) when one comment points outside the diff, without always saying which: check each `line` against the hunks, move the finding that fits none to the nearest line of its hunk, and send again.

## Answer the review (the author)

1. **List the threads still open**, with the identifier of each thread and of its first comment. `--paginate` follows `endCursor` from page to page, so that no thread past the hundredth is left out:

   ```bash
   gh api graphql --paginate -F owner='{owner}' -F repo='{repo}' -F number=<number> -f query='
     query($owner: String!, $repo: String!, $number: Int!, $endCursor: String) {
       repository(owner: $owner, name: $repo) {
         pullRequest(number: $number) {
           reviewThreads(first: 100, after: $endCursor) {
             pageInfo { hasNextPage endCursor }
             nodes { id isResolved path line comments(first: 1) { nodes { databaseId body } } }
           }
         }
       }
     }' --jq '.data.repository.pullRequest.reviewThreads.nodes[] | select(.isResolved | not)'
   ```

2. **Reply in each open thread**, once the fixes are pushed: `Fixed in <commit>:` and what changed, or `Set aside:` and the reason.

   ```bash
   gh api --method POST repos/{owner}/{repo}/pulls/<number>/comments/<databaseId>/replies -f body='Fixed in <commit>: …'
   ```

3. **Resolve the threads of the findings fixed**; a thread set aside stays open, for a human to settle:

   ```bash
   gh api graphql -F id=<thread id> -f query='
     mutation($id: ID!) { resolveReviewThread(input: { threadId: $id }) { thread { isResolved } } }'
   ```

4. **Answer the findings of the review's body**, if any, in one comment on the pull request (`gh pr comment <number>`), each fixed or set aside with the reason.
