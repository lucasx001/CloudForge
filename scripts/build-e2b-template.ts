import { Template, defaultBuildLogger, type TemplateClass } from "e2b";

type TemplateProfile = "polyglot" | "minimal";

const POLYGLOT_APT_PACKAGES = [
  "ripgrep",
  "unzip",
  "zip",
  "ca-certificates",
  "curl",
  "wget",
  "jq",
  "git",
  "build-essential",
  "pkg-config",
  "python3",
  "python3-pip",
  "python3-venv",
  "gnupg",
];

const POLYGLOT_ENVS: Record<string, string> = {
  GOPATH: "/home/user/go",
  JAVA_HOME: "/usr/lib/jvm/java-21",
  COREPACK_HOME: "/usr/local/share/corepack",
  COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
  PATH: "/usr/local/go/bin:/home/user/go/bin:/usr/local/bin:/usr/local/sbin:/usr/sbin:/usr/bin:/sbin:/bin",
};

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw?.trim()) return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return parsed;
}

function parseTemplateProfile(raw: string | undefined): TemplateProfile {
  const normalized = raw?.trim().toLowerCase();
  if (!normalized || normalized === "polyglot") return "polyglot";
  if (normalized === "minimal") return "minimal";
  throw new Error(
    `Invalid E2B_TEMPLATE_PROFILE "${raw}": expected "polyglot" or "minimal"`
  );
}

/**
 * Wrap bash lines in a POSIX-compatible heredoc so `runCmd` (which executes
 * under `/bin/sh`) runs with `bash -euo pipefail` without nested quoting issues.
 */
function bashCmd(lines: string[]): string {
  return ["bash -euo pipefail <<'__CF_EOF__'", ...lines, "__CF_EOF__"].join("\n");
}

function buildMinimalTemplate(): TemplateClass {
  return Template()
    .fromBaseImage()
    .aptInstall(["ripgrep", "unzip", "ca-certificates"])
    .runCmd(
      bashCmd([
        "apt-get clean",
        "rm -rf /var/lib/apt/lists/*",
        "curl -fsSL https://bun.sh/install | BUN_INSTALL=/usr/local bash",
        "bun --version",
        "rg --version",
      ]),
      { user: "root" }
    );
}

function buildPolyglotTemplate(): TemplateClass {
  return (
    Template()
      .fromBaseImage()
      .aptInstall(POLYGLOT_APT_PACKAGES)
      .setEnvs(POLYGLOT_ENVS)
      // Configure PATH and toolchain env vars for both login shells and non-login shells.
      .runCmd(
        bashCmd([
          "cat <<'EOF' > /etc/profile.d/cloudforge-env.sh",
          'export GOPATH="/home/user/go"',
          'export JAVA_HOME="/usr/lib/jvm/java-21"',
          'export COREPACK_HOME="/usr/local/share/corepack"',
          'export COREPACK_ENABLE_DOWNLOAD_PROMPT="0"',
          'case ":$PATH:" in',
          '  *":/usr/local/bin:"*) ;;',
          '  *) export PATH="/usr/local/bin:$PATH" ;;',
          "esac",
          'case ":$PATH:" in',
          '  *":/home/user/go/bin:"*) ;;',
          '  *) export PATH="/home/user/go/bin:$PATH" ;;',
          "esac",
          'case ":$PATH:" in',
          '  *":/usr/local/go/bin:"*) ;;',
          '  *) export PATH="/usr/local/go/bin:$PATH" ;;',
          "esac",
          "EOF",
          "chmod 0644 /etc/profile.d/cloudforge-env.sh",
          "if [ -f /etc/bash.bashrc ] && ! grep -q " + '"cloudforge-env.sh"' + " /etc/bash.bashrc; then",
          `  printf '\\n[ -f /etc/profile.d/cloudforge-env.sh ] && . /etc/profile.d/cloudforge-env.sh\\n' >> /etc/bash.bashrc`,
          "fi",
          "touch /etc/environment",
          'for kv in "GOPATH=/home/user/go" "JAVA_HOME=/usr/lib/jvm/java-21" "COREPACK_HOME=/usr/local/share/corepack" "COREPACK_ENABLE_DOWNLOAD_PROMPT=0"; do',
          '  key="${kv%%=*}"',
          '  if ! grep -q "^${key}=" /etc/environment; then',
          '    echo "$kv" >> /etc/environment',
          "  fi",
          "done",
          "mkdir -p /home/user/go/bin /home/user/go/pkg /home/user/go/src",
          "if id -u user >/dev/null 2>&1; then",
          "  chown -R user:user /home/user/go",
          "fi",
        ]),
        { user: "root" }
      )
      // Install Node.js 22 LTS + Corepack (pnpm & yarn shims) + Bun under /usr/local.
      .runCmd(
        bashCmd([
          'ARCH="$(dpkg --print-architecture)"',
          'case "$ARCH" in',
          '  amd64) NODE_ARCH="x64" ;;',
          '  arm64) NODE_ARCH="arm64" ;;',
          '  *) echo "Unsupported architecture for Node.js: $ARCH" >&2; exit 1 ;;',
          "esac",
          `NODE_TARBALL="$(curl -fsSL https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt | awk -v arch="$NODE_ARCH" '$2 ~ ("linux-" arch "\\\\.tar\\\\.gz$") {print $2; exit}')"`,
          'test -n "$NODE_TARBALL"',
          'curl -fsSL "https://nodejs.org/dist/latest-v22.x/${NODE_TARBALL}" -o /tmp/node.tar.gz',
          "rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack",
          "tar -C /usr/local --strip-components=1 --no-same-owner -xzf /tmp/node.tar.gz",
          "rm -f /tmp/node.tar.gz /usr/local/LICENSE /usr/local/README.md /usr/local/CHANGELOG.md",
          "mkdir -p /usr/local/share/corepack",
          'export COREPACK_HOME="/usr/local/share/corepack"',
          'export COREPACK_ENABLE_DOWNLOAD_PROMPT="0"',
          "rm -f /usr/local/bin/pnpm /usr/local/bin/pnpx /usr/local/bin/yarn /usr/local/bin/yarnpkg",
          "/usr/local/bin/corepack enable --install-directory=/usr/local/bin",
          "/usr/local/bin/corepack prepare pnpm@latest --activate",
          "/usr/local/bin/corepack prepare yarn@stable --activate",
          // Keep Corepack cache usable (and writable for repo-pinned packageManager versions) by sandbox user.
          "if id -u user >/dev/null 2>&1; then",
          "  chown -R user:user /usr/local/share/corepack",
          "  mkdir -p /home/user/.cache/node",
          "  ln -sfn /usr/local/share/corepack /home/user/.cache/node/corepack",
          "  chown -R user:user /home/user/.cache",
          "else",
          "  chmod -R a+rwX /usr/local/share/corepack",
          "fi",
          "curl -fsSL https://bun.sh/install | BUN_INSTALL=/usr/local bash",
        ]),
        { user: "root" }
      )
      // Install Go 1.24.x into /usr/local/go with symlinks in /usr/local/bin.
      .runCmd(
        bashCmd([
          'ARCH="$(dpkg --print-architecture)"',
          'case "$ARCH" in',
          '  amd64) GO_ARCH="amd64" ;;',
          '  arm64) GO_ARCH="arm64" ;;',
          '  *) echo "Unsupported architecture for Go: $ARCH" >&2; exit 1 ;;',
          "esac",
          `GO_VERSION="$(curl -fsSL 'https://go.dev/dl/?mode=json&include=all' | jq -r '[.[] | select(.version | startswith("go1.24."))][0].version // empty')"`,
          'if [ -z "$GO_VERSION" ]; then GO_VERSION="go1.24.0"; fi',
          'curl -fsSL "https://go.dev/dl/${GO_VERSION}.linux-${GO_ARCH}.tar.gz" -o /tmp/go.tar.gz',
          "rm -rf /usr/local/go",
          "tar -C /usr/local --no-same-owner -xzf /tmp/go.tar.gz",
          "rm -f /tmp/go.tar.gz",
          "ln -sf /usr/local/go/bin/go /usr/local/bin/go",
          "ln -sf /usr/local/go/bin/gofmt /usr/local/bin/gofmt",
        ]),
        { user: "root" }
      )
      // Install Java 21 (OpenJDK 21 or Adoptium Temurin on Bookworm), Maven, and Gradle 8.14.
      // Debian Bookworm omits openjdk-21-jdk-headless from main and ships Gradle 4.4.1 (incompatible with Java 21).
      .runCmd(
        bashCmd([
          ". /etc/os-release",
          "apt-get update",
          "if apt-cache show openjdk-21-jdk-headless >/dev/null 2>&1; then",
          "  DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends openjdk-21-jdk-headless maven",
          "else",
          "  mkdir -p /etc/apt/keyrings",
          "  curl -fsSL https://packages.adoptium.net/artifactory/api/gpg/key/public | gpg --dearmor -o /etc/apt/keyrings/adoptium.gpg",
          '  echo "deb [signed-by=/etc/apt/keyrings/adoptium.gpg] https://packages.adoptium.net/artifactory/deb ${VERSION_CODENAME} main" > /etc/apt/sources.list.d/adoptium.list',
          "  apt-get update",
          "  DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends temurin-21-jdk maven",
          "fi",
          "apt-get clean",
          "rm -rf /var/lib/apt/lists/*",
          'JAVA_BIN="$(readlink -f "$(command -v javac)")"',
          'JDK_HOME="$(dirname "$(dirname "$JAVA_BIN")")"',
          'ln -sfn "$JDK_HOME" /usr/lib/jvm/java-21',
          "ln -sf /usr/lib/jvm/java-21/bin/java /usr/local/bin/java",
          "ln -sf /usr/lib/jvm/java-21/bin/javac /usr/local/bin/javac",
          'GRADLE_VERSION="8.14"',
          'curl -fsSL "https://services.gradle.org/distributions/gradle-${GRADLE_VERSION}-bin.zip" -o /tmp/gradle.zip',
          "rm -rf /opt/gradle",
          "mkdir -p /opt/gradle",
          "unzip -q /tmp/gradle.zip -d /opt/gradle",
          "rm -f /tmp/gradle.zip",
          'ln -sfn "/opt/gradle/gradle-${GRADLE_VERSION}" /opt/gradle/current',
          "ln -sf /opt/gradle/current/bin/gradle /usr/local/bin/gradle",
        ]),
        { user: "root" }
      )
      // Install uv (Python tooling) and mise (polyglot version switcher) into /usr/local/bin.
      .runCmd(
        bashCmd([
          'curl -LsSf https://astral.sh/uv/install.sh | env UV_UNMANAGED_INSTALL="/usr/local/bin" sh',
          'curl -fsSL https://mise.run | env MISE_INSTALL_PATH="/usr/local/bin/mise" sh',
          "chmod 0755 /usr/local/bin/uv /usr/local/bin/mise",
          "if [ -e /usr/local/bin/uvx ]; then chmod 0755 /usr/local/bin/uvx; fi",
        ]),
        { user: "root" }
      )
      // Fail-fast verification of all polyglot toolchains and env vars across non-login and login shells.
      .runCmd(
        bashCmd([
          "cat <<'EOF' > /tmp/verify-cloudforge-env.sh",
          "#!/usr/bin/env bash",
          "set -euo pipefail",
          'echo "=== CloudForge Polyglot Verification (${1:-shell}) ==="',
          'echo "node:    $(node -v)"',
          'echo "npm:     $(npm -v)"',
          'echo "pnpm:    $(pnpm -v)"',
          'echo "yarn:    $(yarn -v)"',
          'echo "bun:     $(bun --version)"',
          'echo "go:      $(go version)"',
          'echo "java:    $(java -version 2>&1 | sed -n \'1p\')"',
          'echo "mvn:     $(mvn -version | sed -n \'1p\')"',
          'echo "gradle:  $(gradle --version | awk \'/^Gradle / && !seen {print; seen=1}\')"',
          'echo "python3: $(python3 --version)"',
          'echo "uv:      $(uv --version)"',
          'echo "mise:    $(mise --version)"',
          'echo "rg:      $(rg --version | sed -n \'1p\')"',
          'test "${GOPATH:-}" = "/home/user/go"',
          'test "${COREPACK_ENABLE_DOWNLOAD_PROMPT:-}" = "0"',
          "EOF",
          "chmod 0755 /tmp/verify-cloudforge-env.sh",
          '/bin/bash -c "/tmp/verify-cloudforge-env.sh non-login"',
          '/bin/bash -lc "/tmp/verify-cloudforge-env.sh login"',
          "if id -u user >/dev/null 2>&1; then",
          '  su - user -c "/tmp/verify-cloudforge-env.sh user-login"',
          "fi",
          "rm -f /tmp/verify-cloudforge-env.sh",
        ]),
        { user: "root" }
      )
  );
}

function createTemplate(profile: TemplateProfile): TemplateClass {
  return profile === "minimal" ? buildMinimalTemplate() : buildPolyglotTemplate();
}

async function main() {
  const apiKey = process.env.E2B_API_KEY?.trim();
  if (!apiKey) {
    throw new Error(
      "Missing required environment variable: E2B_API_KEY (set it in .env.local or shell)"
    );
  }

  const name = process.env.E2B_TEMPLATE_NAME?.trim() || "cloudforge-sandbox";
  const profile = parseTemplateProfile(process.env.E2B_TEMPLATE_PROFILE);
  const cpuCount = parsePositiveInt(process.env.E2B_TEMPLATE_CPU, 4);
  const rawMemoryMB = parsePositiveInt(process.env.E2B_TEMPLATE_MEMORY_MB, 4096);
  // E2B 要求 memoryMB 为偶数（且建议 >= 1024）
  const memoryMB = rawMemoryMB % 2 === 0 ? rawMemoryMB : rawMemoryMB + 1;

  console.log(
    `Building E2B custom template "${name}" (profile=${profile}, cpuCount=${cpuCount}, memoryMB=${memoryMB})...`
  );

  const template = createTemplate(profile);

  const buildInfo = await Template.build(template, name, {
    apiKey,
    cpuCount,
    memoryMB,
    onBuildLogs: defaultBuildLogger(),
  });

  console.log("");
  console.log("E2B custom template built successfully!");
  console.log(`  name:       ${buildInfo.name}`);
  console.log(`  profile:    ${profile}`);
  console.log(`  templateId: ${buildInfo.templateId}`);
  console.log(`  buildId:    ${buildInfo.buildId}`);
  console.log("");
  console.log("Next step: set the following env var in Vercel, Trigger.dev, and local .env.local:");
  console.log(`  E2B_TEMPLATE=${buildInfo.name}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
