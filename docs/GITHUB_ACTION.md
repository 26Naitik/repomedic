# RepoMedic Reusable GitHub Action (M6.6)

Run RepoMedic deterministic secret checks, `.repomedic.yml` policy enforcement, and lockfile OSV dependency audits directly inside your own GitHub Actions runner — without uploading private source tarballs to RepoMedic servers or creating a RepoMedic account.

## Usage Example

```yaml
name: RepoMedic PR Check
on:
  pull_request:
    branches: [main]

permissions:
  contents: read
  pull-requests: write

jobs:
  repomedic:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: 26Naitik/repomedic@main
        with:
          path: "."
          github-token: ${{ secrets.GITHUB_TOKEN }}
          comment-pr: "true"
          osv-check: "true"
          fail-on-severity: "HIGH"
```

## Guarantees
- **Zero private code exfiltration:** Static scanning runs locally in your CI runner; OSV lookups can be disabled via `osv-check: "false"`.
- **Masked output:** All workflow annotations (`::error`, `::warning`) and PR comments mask raw secrets before rendering.
- **Explicit evidence levels:** Dependency advisories carry `VERIFIED`; deterministic file findings carry `STATIC`.
