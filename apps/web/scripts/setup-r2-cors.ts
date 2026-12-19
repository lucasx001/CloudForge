import {
  configureR2BucketCors,
  getR2Config,
} from "@/lib/attachments/r2-client";

async function main() {
  const config = getR2Config();
  const appUrl = process.env.APP_URL?.trim().replace(/\/$/, "");
  const allowedOrigins = Array.from(
    new Set(
      [
        "http://localhost:3000",
        "http://127.0.0.1:3000",
        ...(appUrl ? [appUrl] : []),
      ].filter(Boolean)
    )
  );

  const manualCorsJson = JSON.stringify(
    [
      {
        AllowedOrigins: allowedOrigins,
        AllowedMethods: ["PUT", "GET", "HEAD"],
        AllowedHeaders: ["*"],
        ExposeHeaders: ["ETag", "Content-Length", "Content-Type"],
        MaxAgeSeconds: 3600,
      },
    ],
    null,
    2
  );

  console.log(
    `Configuring CORS on Cloudflare R2 bucket "${config.bucketName}" for origins: ${allowedOrigins.join(", ")}...`
  );

  try {
    await configureR2BucketCors(allowedOrigins);
    console.log("Cloudflare R2 Bucket CORS configured successfully!");
  } catch (err) {
    console.warn(
      "Could not set R2 CORS automatically via API (your R2 token may have Object Read & Write scope without Bucket Admin permission)."
    );
    console.warn(
      `Error: ${err instanceof Error ? err.message : String(err)}\n`
    );
    console.log(
      "Please paste the following CORS Policy JSON in Cloudflare Dashboard -> R2 -> Bucket -> Settings -> CORS Policy:\n"
    );
    console.log(manualCorsJson);
    process.exitCode = 1;
  }
}

void main();
