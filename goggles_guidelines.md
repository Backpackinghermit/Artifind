# Goggles

Customize search rankings with Goggles to create personalized search experiences

## Overview

Goggles are a powerful feature that allows you to customize how search results are ranked. Using a simple domain-specific language, you can create instructions to boost, downrank, or completely filter results based on URL patterns, domains, and other criteria. This enables you to build personalized search experiences tailored to specific use cases or audiences.

Goggles work with **LLM Context**, **Web Search**, and **News Search** APIs, giving you fine-grained control over result ranking across different content types.

## Key Features

**Custom Ranking**: Boost, downrank, or completely discard results based on your criteria

**URL Pattern Matching**: Target specific domains, paths, or URL patterns with flexible matching rules

**Multiple Sources**: Combine multiple hosted Goggles or use inline definitions for flexibility

**Open & Shareable**: Host Goggles on GitLab, GitHub repositories, or Gists and share them with others

## Use Cases

Goggles are perfect for:

- **Specialized Search Engines**: Create vertical search experiences (e.g., tech blogs, academic sources only)
- **Content Curation**: Boost trusted sources and demote undesired content
- **Brand Monitoring**: Focus on specific news outlets or exclude competitors
- **Research Applications**: Filter scholarly sources or specific geographic regions
- **Community Tools**: Build search experiences tailored to specific communities or interests

## Using Goggles with the API

LLM Context, Web Search, and News Search APIs accept the `goggles` query parameter / body field. You can provide Goggles in three ways:
- **Hosted Goggles URL**: A link to a Goggles file hosted on GitHub, GitLab, or Gist
- **Inline Specification**: Include Goggles rules directly in the request
- **Mixed**: Combine multiple hosted Goggles and inline rules by passing multiple URLs and inline rules

A maximum of **3 `goggles` values** can be sent per query. Each value can be a hosted Goggles URL or an inline specification (which itself may contain multiple rules across multiple lines), and the three can be mixed freely; sending more returns a `422` validation error.

A value is treated as a hosted Goggles URL only when it uses `https` and has both a host and a path; anything else is parsed as an inline specification and rejected with `422` if it isn't valid. Goggles require the `goggles` option on your plan (included in the Search plan); without it, the `goggles` parameter is ignored.

**Warning:** Hosted Goggles files must be submitted to Brave Search before they can be used with the API. Visit [search.brave.com/goggles/create](https://search.brave.com/goggles/create) to register your Goggle.

### Using a Hosted Goggle

Hosted Goggles are ideal for complex rule sets as they avoid URL length limitations. Simply pass the URL of your hosted Goggles file:

**cURL**

```bash
curl "https://api.search.brave.com/res/v1/llm/context" \
  --url-query "q=programming tutorials" \
  --url-query "goggles=https://raw.githubusercontent.com/brave/goggles-quickstart/main/goggles/tech_blogs.goggle" \
  -H "X-Subscription-Token: YOUR_API_KEY"
```

**Python**

```python
import requests

url = "https://api.search.brave.com/res/v1/llm/context"
headers = {
    "Accept": "application/json",
    "Accept-Encoding": "gzip",
    "X-Subscription-Token": "YOUR_API_KEY"
}
params = {
    "q": "programming tutorials",
    "goggles": "https://raw.githubusercontent.com/brave/goggles-quickstart/main/goggles/tech_blogs.goggle"
}

response = requests.get(url, headers=headers, params=params)
results = response.json()
```

**Node.js**

```js
const url = new URL("https://api.search.brave.com/res/v1/llm/context");
url.searchParams.append("q", "programming tutorials");
url.searchParams.append(
  "goggles",
  "https://raw.githubusercontent.com/brave/goggles-quickstart/main/goggles/tech_blogs.goggle"
);

const response = await fetch(url, {
  headers: {
    Accept: "application/json",
    "Accept-Encoding": "gzip",
    "X-Subscription-Token": "YOUR_API_KEY",
  },
});
const results = await response.json();
console.log(results);
```

### Using Multiple Goggles

You can combine multiple hosted Goggles by passing multiple `goggles` parameters:

**cURL**

```bash
curl "https://api.search.brave.com/res/v1/web/search?q=rust+programming&goggles=https%3A%2F%2Fraw.githubusercontent.com%2Fbrave%2Fgoggles-quickstart%2Fmain%2Fgoggles%2Ftech_blogs.goggle&goggles=https%3A%2F%2Fraw.githubusercontent.com%2Fbrave%2Fgoggles-quickstart%2Fmain%2Fgoggles%2Fhacker_news.goggle" \
  -H "X-Subscription-Token: YOUR_API_KEY"
```

**Python**

```python
import requests

url = "https://api.search.brave.com/res/v1/web/search"
headers = {
    "Accept": "application/json",
    "Accept-Encoding": "gzip",
    "X-Subscription-Token": "YOUR_API_KEY"
}

# Pass multiple goggles as a list
params = [
    ("q", "rust programming"),
    ("goggles", "https://raw.githubusercontent.com/brave/goggles-quickstart/main/goggles/tech_blogs.goggle"),
    ("goggles", "https://raw.githubusercontent.com/brave/goggles-quickstart/main/goggles/hacker_news.goggle")
]

response = requests.get(url, headers=headers, params=params)
results = response.json()
```

**Node.js**

```js
const url = new URL("https://api.search.brave.com/res/v1/web/search");
url.searchParams.append("q", "rust programming");

// Append multiple goggles parameters
url.searchParams.append("goggles", "https://raw.githubusercontent.com/brave/goggles-quickstart/main/goggles/tech_blogs.goggle");
url.searchParams.append("goggles", "https://raw.githubusercontent.com/brave/goggles-quickstart/main/goggles/hacker_news.goggle");

const response = await fetch(url, {
  headers: {
    Accept: "application/json",
    "Accept-Encoding": "gzip",
    "X-Subscription-Token": "YOUR_API_KEY",
  },
});
const results = await response.json();
console.log(results);
```

### Using Inline Goggles Specifications

For simple use cases, you can pass Goggles rules directly in the query parameter. This is useful for quick experiments or simple filtering rules:

**cURL**

```bash
curl -G "https://api.search.brave.com/res/v1/web/search" \
  --data-urlencode "q=web development" \
  --data-urlencode 'goggles=$boost=3,site=dev.to' \
  -H "X-Subscription-Token: YOUR_API_KEY"
```

**Python**

```python
import requests

url = "https://api.search.brave.com/res/v1/web/search"
headers = {
    "Accept": "application/json",
    "Accept-Encoding": "gzip",
    "X-Subscription-Token": "YOUR_API_KEY"
}

# Inline Goggles to boost dev.to results
goggle_rules = "$boost=3,site=dev.to"

params = {
    "q": "web development",
    "goggles": goggle_rules
}

response = requests.get(url, headers=headers, params=params)
results = response.json()
```

**Node.js**

```js
const url = new URL("https://api.search.brave.com/res/v1/web/search");
url.searchParams.append("q", "web development");

// Inline Goggles to boost dev.to results
const gogglesRules = "$boost=3,site=dev.to";
url.searchParams.append("goggles", gogglesRules);

const response = await fetch(url, {
  headers: {
    Accept: "application/json",
    "Accept-Encoding": "gzip",
    "X-Subscription-Token": "YOUR_API_KEY",
  },
});
const results = await response.json();
console.log(results);
```

Delimit the rules with `\n` (encoded to `%0A`) to include multiple inline rules in one `goggles` parameter.

**Note:** For complex Goggles with many rules, use hosted files instead of inline specifications. URL length limits can restrict the number of rules you can include inline.

## Using Goggles with News Search

Goggles work the same way with the News Search API. This allows you to customize news result rankings based on your preferred sources:

```bash
curl "https://api.search.brave.com/res/v1/news/search?q=technology&goggles=https%3A%2F%2Fraw.githubusercontent.com%2Fbrave%2Fgoggles-quickstart%2Fmain%2Fgoggles%2Fhacker_news.goggle" \
  -H "X-Subscription-Token: YOUR_API_KEY"
```

## Goggles Syntax Overview

Goggles use a simple domain-specific language (DSL) to express ranking instructions. Each instruction targets URLs and specifies how matching results should be treated.

### Basic Actions

| Action | Description | Example |
|--------|-------------|---------|
| `$boost` | Increase ranking of matching results | `$boost,site=example.com` |
| `$boost=N` | Boost with specific strength (1-10) | `$boost=5,site=example.com` |
| `$downrank` | Decrease ranking of matching results | `$downrank,site=example.com` |
| `$downrank=N` | Downrank with specific strength (1-10) | `$downrank=3,site=example.com` |
| `$discard` | Completely remove matching results | `$discard,site=example.com` |

### URL Targeting

| Pattern | Description | Example |
|---------|-------------|---------|
| `site=` | Match specific domain | `$boost,site=dev.to` |
| Path patterns | Match URL paths | `/blog/$boost` |
| Wildcards (`*`) | Match any characters | `*/api/*$boost` |

### Example Goggles File

```text
! name: Tech Blogs
! description: Boost results from popular tech blogs
! public: true
! author: Your Name

! Boost popular tech blogs
$boost=3,site=dev.to
$boost=3,site=medium.com
$boost=3,site=hashnode.dev
$boost=2,site=css-tricks.com

! Downrank content farms
$downrank=5,site=w3schools.com

! Discard specific domains entirely
$discard,site=spam-example.com
```

### Conflict Resolution

When multiple instructions match the same URL, Goggles follow this precedence:

1. `$discard` takes highest priority (unless generic)
2. `$boost` takes precedence over `$downrank`
3. Higher strength values take precedence over lower ones

For example, if one rule says `$downrank=3,site=example.com` and another says `$boost=2,site=example.com`, the boost rule wins.

## Creating and Hosting Goggles

To use a hosted Goggle with the API, you need to:

1. **Create a Goggles file** — Write your rules in a plain text file (`.goggle` extension recommended)
2. **Add metadata** — Include required metadata at the top of your file
3. **Host the file** — Upload to one of the supported platforms:
   - [GitHub Gist](https://gist.github.com/) (public or secret)
   - [GitHub](https://github.com/) (public repositories)
   - [GitLab](https://gitlab.com/) (public files or snippets)
4. **Submit for validation** — Register your Goggles at [search.brave.com/goggles/create](https://search.brave.com/goggles/create)

### Required Metadata

Every Goggles file must include these metadata fields at the top:

```text
! name: My Custom Goggles
! description: Brief description of what this Goggles does
! public: false
! author: Your Name
```

### Optional Metadata

Optional metadata can be added to your Goggles file to provide additional information about the Goggles.

```text
! homepage: https://example.com
! issues: https://github.com/YOUR_ORG/YOUR_REPO/issues
! avatar: #FF5733
! license: MIT
```

**Warning:** Goggles must be submitted to Brave Search before they can be used with the API. Visit [search.brave.com/goggles/create](https://search.brave.com/goggles/create) to register your Goggle.

## Limitations

Keep these limitations in mind when creating Goggles:

- **Goggles per query**: Maximum 3 `goggles` values per request (hosted URLs, inline rules, or any mix)
- **File size**: Maximum 2MB per Goggles file
- **Instruction count**: Maximum 100,000 instructions per file
- **Instruction length**: Maximum 500 characters per instruction
- **Wildcards**: Maximum 2 `*` characters per instruction
- **Carets**: Maximum 2 `^` characters per instruction

**Tip:** These limits are designed to ensure good performance while still allowing complex re-ranking logic. Most use cases fit well within these constraints.

## Best Practices

### Start Simple and Iterate

Begin with a few key rules and test their effect on search results. Gradually add more rules as you understand how they interact.

### Use Hosted Goggles for Complex Rules

Inline Goggles specifications are convenient for simple cases, but URL length limits restrict their complexity. For production applications with many rules, always use hosted Goggles files.

### Test with Diverse Queries

A Goggles that works well for one query might behave unexpectedly for others. Test your Goggles with a variety of queries to ensure consistent behavior across different use cases.

### Version Control Your Goggles

Since Brave Search doesn't maintain version history, use Git to track changes to your Goggles files. This allows you to roll back changes if needed and understand how your rules have evolved.

## Example Goggles

Brave provides several example Goggles for learning purposes:

| Goggles | Description |
|---------|-------------|
| [Tech Blogs](https://raw.githubusercontent.com/brave/goggles-quickstart/main/goggles/tech_blogs.goggle) | Boosts content from popular tech blogs |
| [Hacker News](https://raw.githubusercontent.com/brave/goggles-quickstart/main/goggles/hacker_news.goggle) | Prioritizes domains popular with the HN community |
| [No Pinterest](https://raw.githubusercontent.com/brave/goggles-quickstart/main/goggles/no_pinterest.goggle) | Removes Pinterest results |
| [1K Short](https://raw.githubusercontent.com/brave/goggles-quickstart/main/goggles/1k_short.goggle) | Removes top 1,000 most-viewed websites |

Browse more community-created Goggles on the [Goggles Discovery page](https://search.brave.com/goggles/discover).

## Related Resources

**[Goggles Quickstart Guide](https://github.com/brave/goggles-quickstart)**: Complete guide to creating Goggles with syntax reference and examples

**[Web Search API](/documentation/services/web-search)**: Learn about the Web Search API and all available parameters

**[News Search API](/documentation/services/news-search)**: Learn about the News Search API and filtering options

**[Search Operators](/documentation/resources/search-operators)**: Combine Goggles with search operators for even more control