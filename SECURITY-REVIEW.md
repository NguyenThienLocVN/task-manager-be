# Security review: SQL injection, XSS, and file uploads

## Scope and method

This is a static review of the repository's application code, limited to SQL injection, cross-site scripting (XSS), and malicious file uploads. No live system, production configuration, or runtime exploit tests were used. Findings describe the code reviewed and should not be read as a certification of the deployed environment.

## Summary

| # | Severity | File | Lines | Vulnerability | Confidence |
|---|----------|------|-------|---------------|------------|
| 1 | 🟡 MEDIUM | `src/documents/file-storage.ts` | 36-74, 76-91 | Uploaded Office files receive shallow signature/archive checks but no malware or macro-content scanning. | 9/10 |

No confirmed SQL injection or XSS issue was identified in the reviewed application code.

## Finding 1: Uploaded Office files are not scanned for malicious content

- **Severity:** Medium
- **Affected code:** `src/documents/file-storage.ts` (Office format checks and persistence); task source and result upload flows in `src/tasks/tasks.controller.ts` and `src/tasks/workflow/workflow.controller.ts`.
- **Evidence:** Legacy `.doc` and `.xls` files are accepted based on an OLE signature. `.docx` and `.xlsx` files are checked for a ZIP signature and expected entries, but the code does not perform malware scanning or inspect for macros or other embedded active content. Uploads are restricted by file size and count, and task downloads use attachment disposition and `nosniff`; these controls do not establish that a document is safe to open.
- **Impact:** An authorized uploader could store a document containing malicious or unwanted content for other users to download. Risk depends on who can upload, who can access the task, and how recipients handle the file.
- **Recommendation:** Apply the organization's file security policy to uploaded and downloaded documents. Consider server-side malware scanning before making files available, robust structural/content validation, and disallowing legacy Office formats if they are not required. Keep downloads as attachments with `X-Content-Type-Options: nosniff`, as currently implemented.

## Checks with no confirmed finding

- **SQL injection:** No confirmed issue found. Reviewed database calls use bound parameters for values; dynamic table and column choices in task child queries are restricted to an allowlist.
- **XSS:** No confirmed issue found in the reviewed backend code. Email-template values are HTML-escaped before insertion in `src/mail/mail.service.ts` (lines 39-75). This review does not certify frontend code or any deployment-specific rendering paths.

## Limitations

This review did not execute dynamic tests, inspect production infrastructure or database permissions, or verify deployed versions and configuration. It is a scoped code review, not a penetration test or comprehensive security audit.
