<p align="center">
  <a href="http://nestjs.com/" target="blank"><img src="https://nestjs.com/img/logo-small.svg" width="120" alt="Nest Logo" /></a>
</p>

[circleci-image]: https://img.shields.io/circleci/build/github/nestjs/nest/master?token=abc123def456
[circleci-url]: https://circleci.com/gh/nestjs/nest

  <p align="center">A progressive <a href="http://nodejs.org" target="_blank">Node.js</a> framework for building efficient and scalable server-side applications.</p>
    <p align="center">
<a href="https://www.npmjs.com/~nestjscore" target="_blank"><img src="https://img.shields.io/npm/v/@nestjs/core.svg" alt="NPM Version" /></a>
<a href="https://www.npmjs.com/~nestjscore" target="_blank"><img src="https://img.shields.io/npm/l/@nestjs/core.svg" alt="Package License" /></a>
<a href="https://www.npmjs.com/~nestjscore" target="_blank"><img src="https://img.shields.io/npm/dm/@nestjs/common.svg" alt="NPM Downloads" /></a>
<a href="https://circleci.com/gh/nestjs/nest" target="_blank"><img src="https://img.shields.io/circleci/build/github/nestjs/nest/master" alt="CircleCI" /></a>
<a href="https://discord.gg/G7Qnnhy" target="_blank"><img src="https://img.shields.io/badge/discord-online-brightgreen.svg" alt="Discord"/></a>
<a href="https://opencollective.com/nest#backer" target="_blank"><img src="https://opencollective.com/nest/backers/badge.svg" alt="Backers on Open Collective" /></a>
<a href="https://opencollective.com/nest#sponsor" target="_blank"><img src="https://opencollective.com/nest/sponsors/badge.svg" alt="Sponsors on Open Collective" /></a>
  <a href="https://paypal.me/kamilmysliwiec" target="_blank"><img src="https://img.shields.io/badge/Donate-PayPal-ff3f59.svg" alt="Donate us"/></a>
    <a href="https://opencollective.com/nest#sponsor"  target="_blank"><img src="https://img.shields.io/badge/Support%20us-Open%20Collective-41B883.svg" alt="Support us"></a>
  <a href="https://twitter.com/nestframework" target="_blank"><img src="https://img.shields.io/twitter/follow/nestframework.svg?style=social&label=Follow" alt="Follow us on Twitter"></a>
</p>
  <!--[![Backers on Open Collective](https://opencollective.com/nest/backers/badge.svg)](https://opencollective.com/nest#backer)
  [![Sponsors on Open Collective](https://opencollective.com/nest/sponsors/badge.svg)](https://opencollective.com/nest#sponsor)-->

## Description

[Nest](https://github.com/nestjs/nest) framework TypeScript starter repository.

## Project setup

```bash
$ npm install
```

## Task result file upload

`POST /api/tasks/{id}/submit-review` still accepts the existing JSON body (`result`). To attach a file, send `multipart/form-data` with an optional `result` text field and a `file` field. The endpoint keeps the existing `TASK_SUBMIT` permission and workflow checks. It accepts one PDF, PNG, JPG, DOC, DOCX, XLS, or XLSX file up to 25 MB; uploading a replacement file replaces the previous result attachment. DOCX and XLSX uploads must be valid Office archives with the corresponding document or workbook entry.

Task details (`GET /api/tasks/{id}`) include a `resultFiles` array with the file name, MIME type, size, creation time, and `downloadUrl`. Download an attachment from that URL; the endpoint requires task-view permission and verifies that the file belongs to the task.

Multipart uploads decode filenames as UTF-8 for both task result files and documents. This affects new uploads only; previously stored filenames are not modified.

Apply `database/migrations/20261103_create_task_result_files.sql` before deploying this change. Uploaded files are stored using the existing local upload storage.

## Task source document

Apply `database/migrations/20261129_task_source_files.sql` before deploying. If migrations are run by a different database role, grant the backend role `SELECT, INSERT, DELETE` on `public.task_source_files`. Deploy compatible backend instances together.

`POST /api/tasks` still accepts JSON and an optional `documentId` linking an existing document, or no source. The UI can select an existing incoming document from `GET /api/documents/inbox`. Alternatively, use `multipart/form-data` with the same task fields and one `file` field to upload a source file directly. Do not send both `documentId` and a file: the API rejects the request. The upload is attached only to the task and does not create an incoming document. It is separate from result attachments.

Multipart scalar fields are text. Use `true`/`false` for `isImportant` and `isConfidential`, an integer for `priority`, and repeat the `departmentIds` field once per selected department. `mainDepartmentId` remains required when more than one department is selected. Files must be PDF, PNG, JPG, DOC, DOCX, XLS, or XLSX, at most 25 MB, with a matching file signature. DOCX/XLSX must be valid Office archives.

The create response includes `sourceFile` when a file was uploaded; `GET /api/tasks/{id}` returns `sourceFile` metadata and `downloadUrl`, or `null` when there is no uploaded source. The existing `document_id` identifies a linked document. Download an uploaded source from `GET /api/tasks/{id}/source-file`; the existing task-view permission and task-access checks apply. The uploaded source cannot currently be replaced or removed separately; a task with one cannot be updated to link a `documentId`. Deleting the task deletes its uploaded source, but never deletes a linked document.

## Filtering tasks

`GET /api/tasks` and `GET /api/tasks/my-tasks` accept `status`, `overdue`, and `departmentId` query parameters. For example, `GET /api/tasks?status=COMPLETED&overdue=false&departmentId=<department UUID>` returns completed tasks associated with that department. `overdue=true` selects tasks past their due date that are neither completed nor cancelled; `overdue=false` selects tasks that are not overdue, including tasks without a due date and completed/cancelled tasks. These filters can be combined with the existing pagination and other task filters; the response contains `data` and `meta`. Each task in `data` includes `task_attempt_count`, the total number of recorded task alert attempts (0 when none have been recorded).

`status` must be one of `NEW`, `ASSIGNED`, `IN_PROGRESS`, `PENDING_REVIEW`, `COMPLETED`, or `CANCELLED`. `departmentId` must be a department UUID. Both filters are applied together, and normal task visibility permissions still apply. For multi-department tasks, `departmentId` matches a task route; `status` filters the shared task's overall status.

## Task deletion permissions

Apply `database/migrations/20261213_task_delete_permission_overrides.sql` before deploying. An `ADMIN` can inspect effective deletion permissions for accounts in their organization with `GET /api/task-delete-permissions`. To set or override an account's permission, call `PUT /api/task-delete-permissions/{userId}` with `{"enabled":true}` or `{"enabled":false}`. The response and list include `rolePermission`, the explicit `override`, and `hasTaskDeletePermission`. An explicit override takes precedence over role-based `TASK_DELETE`; `false` can therefore revoke a role-inherited permission. An account with effective `TASK_DELETE` may delete any task in the same organization.

## Task alerts

Apply `database/migrations/20261218_task_alerts.sql`, `database/migrations/20261218_task_alerts_attempt_counter.sql`, and then `database/migrations/20261218_task_alerts_global_attempt_counter.sql` before deploying; grant the backend role `SELECT, INSERT, UPDATE, DELETE` on `public.task_alerts` if migrations use a different role. Active users with either the `LANH_DAO_CO_QUAN` or `LANH_DAO_PHONG` role can send alerts and view their history for tasks in their own organization. Role membership is checked in the database, not trusted from the access token.

`POST /api/tasks/{id}/alerts` sends one alert to one active, unlocked recipient:

```json
{
  "recipientId": "<user UUID>",
  "recipientType": "RESPONSIBLE",
  "method": "IN_APP",
  "message": "Đề nghị khẩn trương xử lý công việc"
}
```

`recipientType` is `RESPONSIBLE` (the current responsible user) or `DEPARTMENT_LEADER` (an active `LANH_DAO_PHONG` in the task's department). `method` is `IN_APP` or `EMAIL`; email requires the recipient to have an address. For a multi-department task, include `routeId` for a pending or accepted route; the recipient must match that route. Omit `routeId` for other tasks. Internal alerts create a `TASK_ALERT` notification. Email uses the configured SMTP service.

`GET /api/tasks/{id}/alerts?page=1&limit=20` returns `items`, `total`, `sent`, `failed`, `pending`, `page`, and `limit`. Each item records the sender, recipient, time, method, content, status, `attempt_number` (the persisted sequence number for the task, shared across all recipients and methods), `task_attempt_count` (the total number of recorded attempts for the task), `recipient_method_attempt_count` (a deprecated alias of `task_attempt_count` retained for compatibility), and `recipient_method_sent_count` (successful sends to that recipient by that method). `attempt_number` and `task_attempt_count` are independent of recipient, method, and pagination; for one task they display a single ascending sequence such as 1/3, 2/3, 3/3. The attempt number is reserved before delivery, so it increases even when email delivery fails or remains unconfirmed. Failed email attempts are recorded as `FAILED`; `PENDING` means delivery outcome is not confirmed, including an interruption after SMTP acceptance. Do not retry pending alerts blindly. Counts exclude the legacy `/remind` endpoint. Alert records are removed when the task is deleted.

## Assigning one task to multiple departments

Apply `database/migrations/20261128_multi_department_tasks.sql` before deploying the backend. The migration requires the existing task workflow and result-file tables and must be applied once, with a backup and the usual deployment precautions. It does not convert existing tasks. Deploy compatible backend instances together.

`POST /api/tasks` still creates an unassigned task when `departmentIds` is omitted. To create and assign one shared task, supply a nonempty array of unique department UUIDs from the same organization:

```json
{
  "title": "Công việc chung",
  "organizationId": "00000000-0000-4000-8000-000000000001",
  "dueDate": "2027-01-01",
  "departmentIds": [
    "00000000-0000-4000-8000-000000000002",
    "00000000-0000-4000-8000-000000000003"
  ],
  "mainDepartmentId": "00000000-0000-4000-8000-000000000002"
}
```

Creating with `departmentIds` requires both `TASK_CREATE` and `TASK_ASSIGN`. All departments must be active and belong to the organization; validation, task/route creation, history and notifications are transactional. The response includes `routes` (one per department, with its `id`), and `departmentsWithoutLeaders` for departments without an eligible recipient. Assignment still succeeds for these departments. Active, unlocked users mapped in `task_department_managers` or holding the active `LANH_DAO_PHONG` role in the department receive an internal `TASK_ROUTED` notification. Recipients are deduplicated, including when the issuer is a leader; no email is sent.

Apply `database/migrations/20261129_department_assignment_role.sql` before deploying this version. When assigning multiple departments, `mainDepartmentId` is required and must be one of `departmentIds`. When assigning exactly one department it defaults to that department. Requests without `departmentIds` must not supply `mainDepartmentId`. This changes the create contract for older clients that assign multiple departments.

Each route's `department_role` is `MAIN` (phụ trách chính), `COORDINATE` (phối hợp), or `null` (chưa xác định). It is returned in the create response, `GET /api/tasks/{id}/routes`, and the workflow inbox. It is a display label only and does not change permissions, notifications, or processing. Existing multi-department tasks with multiple active routes retain `null` because the main department is unknown; existing single-department routes are marked `MAIN`. The legacy `/route` endpoint also creates a `MAIN` route.

## Incoming document classification and visibility

Apply `database/migrations/20261203_document_access_and_classification.sql` before deploying. New incoming documents accept `processingType` as `NEEDS_PROCESSING` (default) or `READ_ONLY`; `GET /api/documents/inbox` and `GET /api/documents` can filter with the same `processingType` query parameter. New documents inherit their organization and receiver from the authenticated account.

Incoming documents are scoped to the user's organization. `QUAN_TRI_VIEN` and `LANH_DAO_CO_QUAN` can see all documents in that organization. `LANH_DAO_PHONG` can see documents in fields mapped to their department, plus documents routed/assigned to them or their department by `LANH_DAO_CO_QUAN`. `CHUYEN_VIEN` can see only documents assigned directly to them by `LANH_DAO_CO_QUAN` or `LANH_DAO_PHONG`. Assignments use existing tasks linked by `documentId` and their active assignments/routes. These checks also apply to document details and file previews/downloads.

Manage the many-to-many field/department mapping with `PUT /api/document-fields/{fieldId}/departments`, using `{"departmentIds":["<department UUID>"]}`; an empty array removes the mapping. Only `QUAN_TRI_VIEN` or `LANH_DAO_CO_QUAN` can change it. `GET /api/document-fields` returns each field's `departmentIds`.

Use the route `id` as `routeId` in the JSON body of `POST /api/tasks/{id}/accept`, `/delegate`, `/progress`, `/submit-review` and `/review`. For multipart submission, send `routeId` as a text field. Each route has its own `work_status`, responsible user, progress, result and result file. The existing `GET /api/tasks/{id}/routes` returns these fields; task details list files with their `routeId` and existing download URLs. `POST /api/tasks/{id}/remind?routeId=...` targets that route's responsible user. Existing single-department tasks continue to use their existing requests without `routeId`; `/route` cannot replace the routes of a shared task.

`POST /api/tasks/{id}/accept` also accepts an optional `note` string of up to 2,000 characters, for example `{"routeId":"<route UUID>","note":"Đã tiếp nhận"}`. The note is recorded in the `ACCEPT` history entry's `new_value`, not in the original route note. It is also supported for single-department tasks without `routeId`.

The issuer can manually complete the shared task at any time using `POST /api/tasks/{id}/complete` with `TASK_UPDATE`. This changes the shared task status, but does not stop any department route: pending or unfinished departments can still accept, delegate, update progress, submit and be reviewed. Shared task progress is the average of department progress, so a manually completed task may show less than 100%. Department review does not itself complete the shared task.

The PostgreSQL integration test is opt-in: point `TASK_TEST_DB_SOCKET`, `TASK_TEST_DB_PORT`, `TASK_TEST_DB_USER`, and optionally `TASK_TEST_DB_NAME` at a **disposable** database with the application schema and migration already applied, then run `npx vitest run src/tasks/multi-department.integration.spec.ts`. The test writes fixtures and must not run against production.

## Task reminder email

Configure `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, and `MAIL_FROM` in the backend environment. Configure `FRONTEND_URL` to the frontend origin; reminder links default to `https://qlcv.aiphuongtankhai.vn` when it is unset. The existing transport uses STARTTLS on port 587 (`secure: false`); implicit TLS on port 465 requires changing the transport configuration. Keep credentials out of version control.

The manual `POST /api/tasks/{id}/remind` endpoint sends to the active responsible user's email after task access checks. It is not limited to overdue or approaching deadlines and does not rate-limit requests. SMTP acceptance (`sent: true`) is not proof of delivery. Internal notifications do not automatically send email.

Customize `src/mail/templates/task-reminder.html` using `{{title}}`, `{{description}}`, and `{{dueDate}}`. Values are HTML-escaped. The description is included in email, so consider the organization's policy for confidential tasks and external mail providers. Build with `npm run build` and deploy `dist/mail/templates/task-reminder.html` with the application; changing the source template requires rebuilding and redeploying.

## Compile and run the project

```bash
# development
$ npm run start

# watch mode
$ npm run start:dev

# production mode
$ npm run start:prod
```

## Run tests

```bash
# unit tests
$ npm run test

# e2e tests
$ npm run test:e2e

# test coverage
$ npm run test:cov
```

## Deployment

When you're ready to deploy your NestJS application to production, there are some key steps you can take to ensure it runs as efficiently as possible. Check out the [deployment documentation](https://docs.nestjs.com/deployment) for more information.

If you are looking for a cloud-based platform to deploy your NestJS application, check out [Mau](https://mau.nestjs.com), our official platform for deploying NestJS applications on AWS. Mau makes deployment straightforward and fast, requiring just a few simple steps:

```bash
$ npm install -g @nestjs/mau
$ mau deploy
```

With Mau, you can deploy your application in just a few clicks, allowing you to focus on building features rather than managing infrastructure.

## Observability

In production applications, observability is essential for understanding how your system behaves, detecting issues early, and maintaining reliable performance.

[NestJS Observe](https://observe.nestjs.com) automatically instruments your NestJS application, giving you deep visibility into your system with minimal setup:

- **Distributed tracing:** Follow requests across services and understand how they flow through your system.
- **Waterfall analysis:** Visualize request execution and identify slow operations, bottlenecks, and unexpected delays.
- **Performance analysis:** Analyze application performance in real time and quickly pinpoint areas that need optimization.
- **Metrics:** Track key application and infrastructure metrics to understand system health and performance trends.
- **Logging:** Centralize and correlate logs with traces and other telemetry to make debugging easier.
- **Error tracking:** Detect errors quickly and investigate their root causes with the surrounding context.
- **SLA monitoring:** Track service-level objectives and identify when your application is approaching or exceeding defined thresholds.
- **Alarms and alerts:** Set up alerts for critical errors, performance degradation, SLA violations, and other anomalies so your team can react quickly.

To add it to this project:

```bash
$ npm install @nestjs/observe
```

Then follow the [setup guide](https://docs.nestjs.com/observability/overview) - it takes a single import and an app key.

The free plan needs no payment details and covers 300,000 events a month. You can also browse the [live demo](https://www.observe-demo.nestjs.com/dashboard) first - the whole dashboard over a busy service's data, with nothing to install.

## Resources

Check out a few resources that may come in handy when working with NestJS:

- Visit the [NestJS Documentation](https://docs.nestjs.com) to learn more about the framework.
- For questions and support, please visit our [Discord channel](https://discord.gg/G7Qnnhy).
- To dive deeper and get more hands-on experience, check out our official video [courses](https://courses.nestjs.com/).
- Deploy your application to AWS with the help of [NestJS Mau](https://mau.nestjs.com) in just a few clicks.
- Auto-instrument your application with [NestJS Observe](https://observe.nestjs.com). Distributed tracing, metrics, and logging made easy. Error tracking and performance monitoring for your NestJS applications.
- Visualize your application graph and interact with the NestJS application in real-time using [NestJS Devtools](https://devtools.nestjs.com).
- Need help with your project (part-time to full-time)? Check out our official [enterprise support](https://enterprise.nestjs.com).
- To stay in the loop and get updates, follow us on [X](https://x.com/nestframework) and [LinkedIn](https://linkedin.com/company/nestjs).
- Looking for a job, or have a job to offer? Check out our official [Jobs board](https://jobs.nestjs.com).

## Support

Nest is an MIT-licensed open source project. It can grow thanks to the sponsors and support by the amazing backers. If you'd like to join them, please [read more here](https://docs.nestjs.com/support).

## Stay in touch

- Author - [Kamil Myśliwiec](https://twitter.com/kammysliwiec)
- Website - [https://nestjs.com](https://nestjs.com/)
- Twitter - [@nestframework](https://twitter.com/nestframework)

## License

Nest is [MIT licensed](https://github.com/nestjs/nest/blob/master/LICENSE).
