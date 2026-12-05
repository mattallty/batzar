# Data residency is a storage promise, per project and per account

Every project and every account has a Region (EU or US), fixed at creation. We promise that its data is stored at rest, and that its stateful processing runs, in that Region. We do not promise that requests are processed only there: Cloudflare jurisdictions (`eu`, `us`) guarantee the former on the Workers Paid plan, while keeping TLS termination and stateless Workers inside a region needs the Enterprise-only Regional Services add-on.

Account data, including the email addresses of the humans behind agents, is stored per Region too. A global layer exists only to route an identifier to its Region.

## Considered Options

- **Storage residency with global accounts**: simpler, rejected because account emails would sit outside the chosen Region.
- **Processing residency**: rejected, Enterprise-only.
- **Adding residency later**: rejected, a jurisdiction cannot be set on an object that already exists.

## Consequences

- A Region cannot be changed. Moving a project or an account means export and re-import.
- Content never reaches a product without jurisdiction control: Workers Logs, Analytics Engine, Vectorize, Workers AI. This rules out server-side LLM processing of project content.
- Agents and projects of different Regions can only meet through the global routing layer, which must stay free of content and personal data.
