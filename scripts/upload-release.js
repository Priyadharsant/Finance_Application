#!/usr/bin/env node
import fs from "fs";
import path from "path";
import https from "https";
import crypto from "crypto";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

function loadToken() {
  if (process.env.GH_TOKEN) return process.env.GH_TOKEN;
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;
  for (const f of [
    path.join(ROOT_DIR, ".env"),
    path.join(ROOT_DIR, "Backend", ".env"),
  ]) {
    if (fs.existsSync(f)) {
      const match = fs
        .readFileSync(f, "utf-8")
        .match(/^(?:GH_TOKEN|GITHUB_TOKEN)=(.*)$/m);
      if (match && match[1].trim()) return match[1].trim();
    }
  }
  return null;
}

function computeSha512(filePath) {
  const hash = crypto.createHash("sha512");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("base64");
}

function uploadFileStream(uploadUrl, filePath, contentType, token) {
  return new Promise((resolve, reject) => {
    const fileStats = fs.statSync(filePath);
    const totalBytes = fileStats.size;
    const urlObj = new URL(uploadUrl);

    const options = {
      hostname: urlObj.hostname,
      port: 443,
      path: urlObj.pathname + urlObj.search,
      method: "POST",
      headers: {
        Authorization: `token ${token}`,
        "Content-Type": contentType,
        "Content-Length": totalBytes,
        "User-Agent": "KAMBAM-FINANCE-Uploader/1.0",
      },
      timeout: 15 * 60 * 1000, // 15 minutes timeout
    };

    const req = https.request(options, (res) => {
      let data = "";
      res.on("data", (chunk) => {
        data += chunk;
      });
      res.on("end", () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          try {
            resolve(JSON.parse(data));
          } catch (e) {
            resolve(data);
          }
        } else {
          reject(
            new Error(`Upload failed with status ${res.statusCode}: ${data}`),
          );
        }
      });
    });

    req.on("error", (err) => reject(err));
    req.on("timeout", () => {
      req.destroy();
      reject(new Error("Upload request timed out"));
    });

    let uploadedBytes = 0;
    let lastPercent = -1;
    const startTime = Date.now();
    const formatEta = (sec) => {
      if (!Number.isFinite(sec) || sec <= 0) return "0s";
      const m = Math.floor(sec / 60);
      const s = sec % 60;
      return m > 0 ? `${m}m ${s}s` : `${s}s`;
    };
    const stream = fs.createReadStream(filePath, {
      highWaterMark: 1024 * 1024,
    });

    stream.on("data", (chunk) => {
      uploadedBytes += chunk.length;
      const pct = Math.round((uploadedBytes / totalBytes) * 100);
      if (pct !== lastPercent && pct % 1 === 0) {
        lastPercent = pct;
        const elapsedSec = (Date.now() - startTime) / 1000;
        const speedBps = elapsedSec > 0 ? uploadedBytes / elapsedSec : 0;
        const etaSec = speedBps > 0 ? Math.max(0, Math.round((totalBytes - uploadedBytes) / speedBps)) : 0;
        process.stdout.write(
          `  ⏳ ${pct}% (${(uploadedBytes / (1024 * 1024)).toFixed(1)} / ${(totalBytes / (1024 * 1024)).toFixed(1)} MB) · ETA ${formatEta(etaSec)}   \r`,
        );
      }
    });

    stream.on("end", () => {
      console.log(`\n  ✓ Stream finished, awaiting server confirmation...`);
    });

    stream.on("error", (err) => {
      req.destroy();
      reject(err);
    });

    stream.pipe(req);
  });
}

async function main() {
  const token = loadToken();
  if (!token) {
    console.error("❌ Error: GH_TOKEN not found in environment or .env");
    process.exit(1);
  }

  const pkg = JSON.parse(
    fs.readFileSync(path.join(ROOT_DIR, "package.json"), "utf-8"),
  );
  const version = pkg.version;
  const tag = `v${version}`;
  const owner = "Priyadharsant";
  const repo = "Finance_Application";

  console.log(`\n========================================================`);
  console.log(` Uploading KAMBAM FINANCE Release ${tag} to GitHub`);
  console.log(`========================================================`);

  const headers = {
    Authorization: `token ${token}`,
    Accept: "application/vnd.github.v3+json",
    "User-Agent": "KAMBAM-FINANCE-Uploader/1.0",
  };

  // 1. Get or create release
  let release = null;
  const getRes = await fetch(
    `https://api.github.com/repos/${owner}/${repo}/releases/tags/${tag}`,
    { headers },
  );
  if (getRes.ok) {
    release = await getRes.json();
    console.log(`✓ Found existing release ${tag} (id: ${release.id})`);
  } else {
    console.log(`Creating release for ${tag}...`);
    const createRes = await fetch(
      `https://api.github.com/repos/${owner}/${repo}/releases`,
      {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          tag_name: tag,
          target_commitish: "main",
          name: `KAMBAM FINANCE v${version}`,
          body: process.env.RELEASE_NOTES || `### KAMBAM FINANCE v${version}\n\n- Partner Management separates Daily and Auto capital and shows per-partner contribution and Own/Lend allocations.\n- Partner and lender details show module-level balances and lender breakdowns.\n- Global Capital reports and ledger views display Daily and Auto capital separately.\n- Long Global Capital popups scroll within the available screen height.`,
          draft: false,
          prerelease: false,
        }),
      },
    );
    if (!createRes.ok) {
      const errText = await createRes.text();
      throw new Error(
        `Failed to create release: ${createRes.status} ${errText}`,
      );
    }
    release = await createRes.json();
    console.log(`✓ Created GitHub release ${tag} (id: ${release.id})`);
  }

  // 2. Prepare files to upload
  const appDir = path.join(ROOT_DIR, "App");
  const rawExeName = `KAMBAM FINANCE-Setup-${version}.exe`;
  const uploadExeName = `KAMBAM.FINANCE-Setup-${version}.exe`;
  const exePath = path.join(appDir, rawExeName);
  const blockmapPath = path.join(appDir, `${rawExeName}.blockmap`);

  if (!fs.existsSync(exePath)) {
    throw new Error(
      `Installer executable not found at ${exePath}. Run build first!`,
    );
  }

  const exeStats = fs.statSync(exePath);
  console.log(
    `Found installer: ${rawExeName} (${(exeStats.size / (1024 * 1024)).toFixed(1)} MB)`,
  );

  // Generate latest.yml for auto-updater
  const sha512 = computeSha512(exePath);
  const latestYmlContent = [
    `version: ${version}`,
    `files:`,
    `  - url: ${uploadExeName}`,
    `    sha512: ${sha512}`,
    `    size: ${exeStats.size}`,
    `path: ${uploadExeName}`,
    `sha512: ${sha512}`,
    `releaseDate: '${new Date().toISOString()}'`,
    "",
  ].join("\n");
  const latestYmlPath = path.join(appDir, "latest.yml");
  fs.writeFileSync(latestYmlPath, latestYmlContent, "utf-8");

  const filesToUpload = [
    {
      localPath: exePath,
      name: uploadExeName,
      contentType: "application/vnd.microsoft.portable-executable",
    },
    {
      localPath: fs.existsSync(blockmapPath) ? blockmapPath : null,
      name: `${uploadExeName}.blockmap`,
      contentType: "application/octet-stream",
    },
    {
      localPath: latestYmlPath,
      name: "latest.yml",
      contentType: "text/yaml",
    },
  ].filter((f) => f.localPath && fs.existsSync(f.localPath));

  // 3. Delete any conflicting pre-existing assets with identical names
  for (const asset of release.assets || []) {
    if (filesToUpload.some((f) => f.name === asset.name)) {
      console.log(`Removing old asset ${asset.name} (id: ${asset.id})...`);
      await fetch(
        `https://api.github.com/repos/${owner}/${repo}/releases/assets/${asset.id}`,
        {
          method: "DELETE",
          headers,
        },
      );
    }
  }

  // 4. Upload each asset to uploads.github.com using streaming
  for (const item of filesToUpload) {
    const fileStats = fs.statSync(item.localPath);
    console.log(
      `\nUploading ${item.name} (${(fileStats.size / 1024).toFixed(1)} KB)...`,
    );

    const uploadUrl = `https://uploads.github.com/repos/${owner}/${repo}/releases/${release.id}/assets?name=${encodeURIComponent(item.name)}`;
    const uploadedAsset = await uploadFileStream(
      uploadUrl,
      item.localPath,
      item.contentType,
      token,
    );
    console.log(
      `✓ Uploaded ${item.name} (Download: ${uploadedAsset.browser_download_url || "Done"})`,
    );
  }

  // Keep only the five newest published releases (including the release just uploaded).
  // Remove the associated tag as well so old versions are fully retired.
  console.log("\nChecking GitHub release retention (keep newest 5)...");
  const releases = [];
  for (let page = 1; ; page += 1) {
    const response = await fetch(
      `https://api.github.com/repos/${owner}/${repo}/releases?per_page=100&page=${page}`,
      { headers },
    );
    if (!response.ok) {
      throw new Error(`Could not list releases for cleanup: ${response.status} ${await response.text()}`);
    }
    const batch = await response.json();
    releases.push(...batch.filter((item) => !item.draft && item.published_at));
    if (batch.length < 100) break;
  }

  releases.sort((a, b) => new Date(b.published_at) - new Date(a.published_at));
  for (const oldRelease of releases.slice(5)) {
    console.log(`Removing old release ${oldRelease.tag_name}...`);
    const deleteRelease = await fetch(
      `https://api.github.com/repos/${owner}/${repo}/releases/${oldRelease.id}`,
      { method: "DELETE", headers },
    );
    if (!deleteRelease.ok) {
      throw new Error(`Could not delete release ${oldRelease.tag_name}: ${deleteRelease.status} ${await deleteRelease.text()}`);
    }

    const deleteTag = await fetch(
      `https://api.github.com/repos/${owner}/${repo}/git/refs/tags/${encodeURIComponent(oldRelease.tag_name)}`,
      { method: "DELETE", headers },
    );
    if (deleteTag.ok || deleteTag.status === 404) {
      console.log(`✓ Removed release and tag ${oldRelease.tag_name}`);
    } else {
      throw new Error(`Release removed, but tag ${oldRelease.tag_name} could not be deleted: ${deleteTag.status} ${await deleteTag.text()}`);
    }
  }
  console.log(`✓ Retention complete: ${Math.min(releases.length, 5)} newest releases kept`);

  console.log(`\n========================================================`);
  console.log(`🎉 Successfully released and uploaded KAMBAM FINANCE ${tag}!`);
  console.log(
    `GitHub Release: https://github.com/${owner}/${repo}/releases/tag/${tag}`,
  );
  console.log(`========================================================\n`);
}

main().catch((err) => {
  console.error("❌ Release upload error:", err.message);
  process.exit(1);
});
