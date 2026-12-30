import { execFile } from "node:child_process";
import { chmod, cp, mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";

import { checkOutput, publishFile } from "./lib/output.ts";

const run = promisify(execFile);
const packaging = fileURLToPath(new URL("../packaging/linux", import.meta.url));

async function main() {
    const { values } = parseArgs({
        options: {
            input: { type: "string" },
            version: { type: "string" },
            output: { type: "string" },
            appimagetool: { type: "string", default: "appimagetool" },
            force: { type: "boolean", short: "f", default: false },
            help: { type: "boolean", short: "h" }
        }
    });
    if (values.help) {
        console.log(
            `
Usage: node scripts/packageAppImage.ts --input DIR --version VERSION --output FILE [--appimagetool PATH] [--force|-f]

Packages a patched Linux desktop build directory as an x86_64 AppImage.
--appimagetool defaults to appimagetool on PATH; it can be an AppImage file.
--force, -f overwrites an existing output file.`.trim()
        );
        return;
    }
    if (!values.input || !values.version || !values.output) {
        throw new Error("Specify --input, --version and --output. Use --help for details.");
    }
    if (!/^[0-9]+(\.[0-9]+)+$/.test(values.version)) {
        throw new Error(`Invalid version: ${values.version}`);
    }

    const source = resolve(values.input);
    const info = await stat(source).catch(() => undefined);
    if (!info?.isDirectory()) {
        throw new Error(`Input build directory not found: ${values.input}`);
    }
    const destination = resolve(values.output);
    checkOutput(destination, values.force);

    const stagingDirectory = await mkdtemp(join(dirname(destination), ".discord-phoenix-appimage-"));
    const appDir = join(stagingDirectory, "DiscordPhoenix.AppDir");
    const stagedOutput = join(stagingDirectory, "discord-phoenix.AppImage");
    try {
        const usr = join(appDir, "usr");
        await mkdir(usr, { recursive: true });
        await cp(source, usr, { recursive: true });

        const launcher = join(usr, "bin", "discord-phoenix");
        if (!(await stat(launcher).catch(() => undefined))?.isFile()) {
            const binFallback = join(usr, "bin", "DiscordDevelopment");
            const rootFallback = join(usr, "DiscordDevelopment");
            if ((await stat(binFallback).catch(() => undefined))?.isFile()) {
                await symlink("DiscordDevelopment", launcher);
            } else if ((await stat(rootFallback).catch(() => undefined))?.isFile()) {
                await symlink("../DiscordDevelopment", launcher);
            } else {
                throw new Error(
                    "Expected a Linux desktop build containing bin/discord-phoenix or bin/DiscordDevelopment."
                );
            }
        }

        const desktop = join(packaging, "applications", "com.discord.libdiscord.desktop");
        const applications = join(usr, "share", "applications");
        const shareIcons = join(usr, "share", "icons");
        await mkdir(applications, { recursive: true });
        await mkdir(shareIcons, { recursive: true });
        await cp(desktop, join(appDir, "com.discord.libdiscord.desktop"));
        await cp(desktop, join(applications, "com.discord.libdiscord.desktop"));
        await cp(join(packaging, "icons", "hicolor"), join(shareIcons, "hicolor"), { recursive: true });
        await cp(
            join(packaging, "icons", "hicolor", "512x512", "apps", "com.discord.libdiscord.png"),
            join(appDir, "com.discord.libdiscord.png")
        );

        const appRun = join(appDir, "AppRun");
        await writeFile(
            appRun,
            [
                "#!/bin/sh",
                "",
                'SELF=$(readlink -f "$0")',
                "HERE=${SELF%/*}",
                "",
                'ICON_DIR="$HOME/.local/share/icons/hicolor/512x512/apps"',
                'ICON="$ICON_DIR/com.discord.libdiscord.png"',
                'if [ ! -f "$ICON" ] || [ "$HERE/com.discord.libdiscord.png" -nt "$ICON" ]; then',
                '    mkdir -p "$ICON_DIR" 2>/dev/null || true',
                '    cp -f "$HERE/com.discord.libdiscord.png" "$ICON" 2>/dev/null || true',
                '    gtk-update-icon-cache -f -t "$HOME/.local/share/icons/hicolor" 2>/dev/null || true',
                "fi",
                "",
                'DESKTOP_DIR="$HOME/.local/share/applications"',
                "ENTRY=com.discord.libdiscord.desktop",
                'mkdir -p "$DESKTOP_DIR" 2>/dev/null || true',
                "{",
                '    grep -v -e "^Exec=" -e "^Icon=" "$HERE/com.discord.libdiscord.desktop"',
                `    printf 'Icon=%s\\nExec="%s" %%u\\n' "$ICON" "\${APPIMAGE:-$SELF}"`,
                `} > "$DESKTOP_DIR/$ENTRY" 2>/dev/null || true`,
                'update-desktop-database "$DESKTOP_DIR" 2>/dev/null || true',
                "",
                'exec "$HERE/usr/bin/discord-phoenix" "$@"',
                ""
            ].join("\n"),
            { mode: 0o755 }
        );
        await chmod(appRun, 0o755);

        await run(values.appimagetool, ["--no-appstream", appDir, stagedOutput], {
            env: {
                ...process.env,
                APPIMAGE_EXTRACT_AND_RUN: "1",
                ARCH: "x86_64",
                VERSION: values.version
            },
            maxBuffer: 16 * 1024 * 1024
        });
        await publishFile(stagedOutput, destination, values.force);
        console.log(destination);
    } finally {
        await rm(stagingDirectory, { recursive: true, force: true });
    }
}

main().catch(error => {
    if (error.code === "ENOENT" && error.path === "appimagetool") {
        console.error("AppImage packaging requires appimagetool. Pass its path with --appimagetool.");
    } else {
        console.error(error.message);
    }
    process.exitCode = 1;
});
