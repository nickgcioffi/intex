# AGENTS.md

## Project Overview

INTEX is a BYU Information Systems educational project developed by a team of four students. Code comprehension, maintainability, and student ownership are primary requirements alongside application functionality.

## Technology Stack

- Node.js with CommonJS (`require`)
- Express.js
- EJS
- Bootstrap
- PostgreSQL
- Knex.js
- bcrypt
- express-session
- AWS Elastic Beanstalk and RDS

Do not introduce alternative frameworks, libraries, or architectural patterns without explicit approval.

## Architectural Principles

- Follow a monolithic architecture.
- Use `index.js` as the primary application entry point.
- Keep routes, middleware, and database configuration in `index.js` unless separation is explicitly requested.
- Prefer explicit route definitions over dynamically generated routes.
- Use Knex for database operations.
- Use server-side rendering with EJS.
- Refactor in response to actual complexity rather than anticipated complexity.
- Avoid unnecessary abstraction, dependency injection, design patterns, and wrapper functions.

## Code Ownership

- All code should be understandable by undergraduate Information Systems students.
- Prefer techniques consistent with BYU IS 401–404 coursework.
- Write readable, straightforward code over clever or excessively concise implementations.
- Do not introduce unfamiliar programming patterns without explaining their purpose.
- Prefer existing project conventions over personal architectural preferences.
- Students must be able to explain, modify, and troubleshoot the generated code independently.

## Development Practices

- Make the smallest reasonable change necessary to fulfill a request.
- Do not refactor unrelated code.
- Do not restructure the application without explicit approval.
- Do not install new dependencies without explaining their necessity and obtaining approval.
- Use descriptive variable and function names.
- For IS 403, add a short purpose comment to each route you create or change. Explain why input is validated, related writes share a transaction, or a fallback exists. Avoid comments that merely repeat the code.
- Prefer incremental, independently testable changes.

## Security

Simplicity must not come at the expense of security.

- Hash passwords using bcrypt.
- Store credentials and secrets in environment variables.
- Never commit secrets or sensitive information.
- Validate user input on the server.
- Use parameterized database queries through Knex.
- Enforce authentication and authorization on the server.
- Implement appropriate session security, CSRF protection, and rate limiting before public deployment.
- Do not remove existing security controls merely to simplify code.
- Explain security implementations so that students understand their purpose.

## Database

- PostgreSQL is the source of truth for persistent application data.
- Maintain compatibility with AWS RDS.
- Use the existing database schema and naming conventions.
- Do not modify database schemas or execute destructive operations without explicit approval.
- Enforce data integrity through appropriate database constraints.

## Deployment

- Maintain compatibility with AWS Elastic Beanstalk.
- Preserve existing deployment workflows unless explicitly instructed otherwise.
- Do not provision AWS resources or modify infrastructure without approval.
- Consider infrastructure costs when proposing changes.

## Agent Behavior

Before making significant changes:

1. Inspect the existing implementation.
2. Identify the minimum changes required.
3. Explain any significant architectural decisions.
4. Obtain approval before introducing major architectural changes.
5. If a user request conflicts with the guiding principles or established architectural conventions, identify the specific conflict, explain its implications, and request confirmation before proceeding. Do not silently override these principles or reinterpret the request. Explicitly approved exceptions apply only to the current task unless AGENTS.md is updated.

After making changes:

1. Summarize what changed.
2. Identify modified files.
3. Report testing results.
4. Disclose assumptions, limitations, and unresolved issues.

## Guiding Principle

Build software that the team can understand, maintain, and explain. Working code that students cannot understand is not considered a successful implementation.