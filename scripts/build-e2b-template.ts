import { Template, defaultBuildLogger } from "e2b";

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw?.trim()) return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return parsed;
}

async function main() {
  const apiKey = process.env.E2B_API_KEY?.trim();
  if (!apiKey) {
    throw new Error(
      "Missing required environment variable: E2B_API_KEY (set it in .env.local or shell)"
    );
  }

  const name = process.env.E2B_TEMPLATE_NAME?.trim() || "cloudforge-sandbox";
  const cpuCount = parsePositiveInt(process.env.E2B_TEMPLATE_CPU, 4);
  const rawMemoryMB = parsePositiveInt(process.env.E2B_TEMPLATE_MEMORY_MB, 4096);
  // E2B 要求 memoryMB 为偶数（且建议 >= 1024）
  const memoryMB = rawMemoryMB % 2 === 0 ? rawMemoryMB : rawMemoryMB + 1;

  console.log(
    `Building E2B custom template "${name}" (cpuCount=${cpuCount}, memoryMB=${memoryMB})...`
  );

  const template = Template()
    .fromBaseImage()
    .aptInstall(["ripgrep", "unzip", "ca-certificates"])
    .runCmd(
      "curl -fsSL https://bun.sh/install | BUN_INSTALL=/usr/local bash && bun --version && rg --version",
      { user: "root" }
    );

  const buildInfo = await Template.build(template, name, {
    apiKey,
    cpuCount,
    memoryMB,
    onBuildLogs: defaultBuildLogger(),
  });

  console.log("");
  console.log("E2B custom template built successfully!");
  console.log(`  name:       ${buildInfo.name}`);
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
