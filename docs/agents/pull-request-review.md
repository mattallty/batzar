# Pull request review: GitHub

The review of a pull request lives on GitHub as a review whose findings sit on the lines of the diff, each one a thread that the author answers and resolves. Author and reviewer may be the same GitHub account: GitHub then accepts a review of the event `COMMENT` only, which is the one to send; approving, or asking for changes, is for another account.

## Post the review (the reviewer)

Send every finding in one review, so that the pull request shows one review rather than a comment per finding.

1. Write the review as JSON, here `review.json`:

   ```json
   {
     "commit_id": "<head commit of the pull request>",
     "event": "COMMENT",
     "body": "<the summary, then every finding that sits on no line of the diff>",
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

   - `commit_id`: `gh pr view <number> --json headRefOid --jq .headRefOid`.
   - `line` is a line of the file at that commit, and it must fall inside a hunk of the diff (`gh pr diff <number>`). A finding about a line outside the diff, a file the pull request does not touch, or the pull request as a whole goes in `body`.
   - Each finding's body says the problem, a concrete failure scenario and its severity (a bug the change introduces, a pre-existing issue, or a nit).

2. Send it: `gh api --method POST repos/{owner}/{repo}/pulls/<number>/reviews --input review.json`. GitHub refuses the whole review when one comment points outside the diff; move that finding to `body` and send again.

## Answer the review (the author)

1. **List the threads**, with the identifier of each thread and of its first comment:

   ```bash
   gh api graphql -F owner='{owner}' -F repo='{repo}' -F number=<number> -f query='
     query($owner: String!, $repo: String!, $number: Int!) {
       repository(owner: $owner, name: $repo) {
         pullRequest(number: $number) {
           reviewThreads(first: 100) {
             nodes { id isResolved path line comments(first: 1) { nodes { databaseId body } } }
           }
         }
       }
     }'
   ```

2. **Reply in each thread**, once the fixes are pushed: `Fixed in <commit>.` and what changed, or `Set aside:` and the reason.

   ```bash
   gh api --method POST repos/{owner}/{repo}/pulls/<number>/comments/<databaseId>/replies -f body='Fixed in <commit>: …'
   ```

3. **Resolve the threads of the findings fixed**; a thread set aside stays open, for a human to settle:

   ```bash
   gh api graphql -F id=<thread id> -f query='
     mutation($id: ID!) { resolveReviewThread(input: { threadId: $id }) { thread { isResolved } } }'
   ```

4. **Answer the findings of the review's body** in one comment on the pull request (`gh pr comment <number>`), each fixed or set aside with the reason.
