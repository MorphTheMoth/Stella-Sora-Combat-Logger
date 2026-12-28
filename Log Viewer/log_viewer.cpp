#include <cstdio>
#include <cstdlib>
#include <cstdint>
#include <ctime>
#include <string>
#include <fstream>
#include <sstream>
#include <mutex>
#include <vector>
#include <algorithm>
#include <set>
#include <map>
#include <unordered_map>
#include <filesystem>
#include <cctype>
#include <atomic>
#include <thread>
#include <chrono>
#include <regex>

#ifdef _WIN32
    #define WIN32_LEAN_AND_MEAN
    #include <windows.h>
    #include <shlobj.h>
    #include <shellapi.h>
#else
    #include <unistd.h>
    #include <pwd.h>
    #include <sys/types.h>
    #include <sys/stat.h>
    #include <dirent.h>
#endif

#include "mongoose.h"
#include "../Logger Dll/include/json.hpp"
#include "gzip_util.h"
#include "value_snapshot.h"

using json = nlohmann::json;

// =============================================================================
//  Logging
// =============================================================================

static std::mutex log_mutex;
static void HttpLog(int status, const std::string& method, const std::string& uri,
                    const std::string& query, const std::string& remote_addr) {
    time_t now = time(nullptr);
    struct tm* t = localtime(&now);
    char ts[16];
    strftime(ts, sizeof(ts), "%H:%M:%S", t);

    // Colour codes (skipped on Windows unless ANSI is enabled)
#ifndef _WIN32
    const char* col_reset  = "\033[0m";
    const char* col_status = (status >= 500) ? "\033[31m"   // red
                           : (status >= 400) ? "\033[33m"   // yellow
                           :                   "\033[32m";  // green
    const char* col_dim    = "\033[2m";
#else
    const char* col_reset  = "";
    const char* col_status = "";
    const char* col_dim    = "";
#endif

    std::string full_uri = query.empty() ? uri : uri + "?" + query;

    std::lock_guard<std::mutex> lk(log_mutex);
    printf("%s[%s]%s %s%-3d%s  %-6s %s  %s%s%s\n",
           col_dim,    ts,          col_reset,
           col_status, status,      col_reset,
           method.c_str(),
           full_uri.c_str(),
           col_dim, remote_addr.c_str(), col_reset);
    fflush(stdout);
}

static void ServerLog(const char* fmt, ...) {
    time_t now = time(nullptr);
    struct tm* t = localtime(&now);
    char ts[16];
    strftime(ts, sizeof(ts), "%H:%M:%S", t);

    std::lock_guard<std::mutex> lk(log_mutex);
#ifndef _WIN32
    printf("\033[2m[%s]\033[0m \033[36m*\033[0m ", ts);
#else
    printf("[%s] * ", ts);
#endif
    va_list ap;
    va_start(ap, fmt);
    vprintf(fmt, ap);
    va_end(ap);
    printf("\n");
    fflush(stdout);
}

// =============================================================================
//  Files Whitelist
// =============================================================================

static std::set<std::string> g_static_files;

// ─── HTTP caching helpers ─────────────────────────────────────────────────────
// FNV-1a 64-bit content hash → ETag. Deterministic across runs, so the same
// file revalidates as unchanged even after the server restarts.
static std::string ComputeETag(const std::string& body) {
    uint64_t h = 1469598103934665603ULL;
    for (unsigned char ch : body) { h ^= ch; h *= 1099511628211ULL; }
    char buf[24];
    snprintf(buf, sizeof(buf), "\"%016llx\"", (unsigned long long) h);
    return buf;
}

// Serve a fully-read file body with proper revalidation caching:
// 'Cache-Control: no-cache' lets the browser cache the response but forces a
// revalidation request on every use; the ETag lets the server answer
// 304 Not Modified when the file is unchanged, so a reload costs one tiny
// request, and an edited file is picked up automatically - no manual ?v=
// cache-busting needed. Returns the status code sent (200 or 304).
static int ServeBodyWithETag(struct mg_connection* c, struct mg_http_message* hm,
                             const std::string& body, const std::string& contentType) {
    std::string etag = ComputeETag(body);
    struct mg_str* inm = mg_http_get_header(hm, "If-None-Match");
    if (inm != NULL && mg_strcasecmp(*inm, mg_str(etag.c_str())) == 0) {
        mg_http_reply(c, 304, "Cache-Control: no-cache\r\n", "");
        return 304;
    }
    std::string hdr = "Content-Type: " + contentType +
        "\r\nCache-Control: no-cache\r\nETag: " + etag + "\r\n";
    // Mongoose's formatter does not support %zu; construct the length ourselves.
    std::string response = "HTTP/1.1 200 OK\r\n" + hdr +
        "Content-Length: " + std::to_string(body.size()) + "\r\n\r\n";
    mg_send(c, response.data(), response.size());
    mg_send(c, body.data(), body.size());
    c->is_resp = 0;  // Allow the next request on this keep-alive connection.
    return 200;
}

// Populate the set by scanning a directory recursively once at startup.
// Supports subdirectories (e.g. styles/*.css, src/**/*.js) in both -local and
// remote modes while excluding separate sub-apps, caches, and dotfiles.
void ScanStaticFolder(const std::string& folder) {
    namespace fs = std::filesystem;
    g_static_files.clear();
    static const std::set<std::string> kSkipTopDirs = {
        "mogsData", "playground", "Emblem Tracker", "Star Tower Tracker",
        "data", "ssassets"
    };
    try {
        for (auto it = fs::recursive_directory_iterator(folder);
             it != fs::recursive_directory_iterator(); ++it) {
            std::string name = it->path().filename().string();
            if (name.empty() || name[0] == '.') {
                if (it->is_directory()) it.disable_recursion_pending();
                continue;
            }
            if (it->is_directory()) {
                if (it.depth() == 0 && kSkipTopDirs.count(name) > 0) {
                    it.disable_recursion_pending();
                }
                continue;
            }
            if (!it->is_regular_file()) continue;
            std::string rel = fs::relative(it->path(), folder).generic_string();
            if (rel.empty() || rel.find("..") != std::string::npos) continue;
            g_static_files.insert(rel);
        }
        ServerLog("Static file whitelist: %zu files scanned from %s",
                  g_static_files.size(), folder.c_str());
    } catch (...) {
        ServerLog("Could not scan static folder '%s'", folder.c_str());
    }
}

std::string GetContentType(const std::string& filename) {
    auto ext_pos = filename.rfind('.');
    if (ext_pos == std::string::npos) return "application/octet-stream";
    std::string ext = filename.substr(ext_pos);
    if (ext == ".html" || ext == ".htm")  return "text/html";
    if (ext == ".js")                     return "application/javascript";
    if (ext == ".css")                    return "text/css";
    if (ext == ".json")                   return "application/json";
    if (ext == ".png")                    return "image/png";
    if (ext == ".webp")                   return "image/webp";
    return "application/octet-stream";
}

// =============================================================================
//  Global log file path
// =============================================================================
std::string LOG_FILE;
static std::string g_saved_logs_dir;  // non-empty overrides SavedLogsDir()
static bool g_local_mode = false;
static int  g_port = 9299;

static std::string EMBLEM_LOG_PATH;
static std::string ASCENSION_LOG_PATH;
static const std::string EMBLEM_DIR = "Emblem Tracker";
static const std::string ASCENSION_DIR = "Star Tower Tracker";
static std::string g_stella_data_dir;
static std::string g_ssassets_dir;
static const char* STELLA_DATA_REMOTE_BASE =
    "https://raw.githubusercontent.com/AutumnVN/ss-data/refs/heads/main/";
static const char* SSASSETS_REMOTE_BASE =
    "https://raw.githubusercontent.com/AutumnVN/ssassets/main/";

static const char* REMOTE_BASE =
    "https://raw.githubusercontent.com/MorphTheMoth/Stella-Sora-Combat-Logger/refs/heads/main/Log%20Viewer";

// =============================================================================
//  Remote file fetch - WinINet on Windows, libcurl on Linux
// =============================================================================
#ifdef _WIN32
#include <wininet.h>

static std::string FetchRemoteFile(const std::string& url) {
    ServerLog("Fetching: %s", url.c_str());
    std::string result;

    HINTERNET hInet = InternetOpenA("LogViewer/1.0",
                                    INTERNET_OPEN_TYPE_PRECONFIG,
                                    NULL, NULL, 0);
    if (!hInet) {
        ServerLog("FetchRemoteFile: InternetOpen failed (%lu)", GetLastError());
        return result;
    }

    HINTERNET hUrl = InternetOpenUrlA(hInet, url.c_str(), NULL, 0,
                                      INTERNET_FLAG_SECURE |
                                      INTERNET_FLAG_RELOAD |
                                      INTERNET_FLAG_NO_CACHE_WRITE,
                                      0);
    if (!hUrl) {
        ServerLog("FetchRemoteFile: InternetOpenUrl failed (%lu)", GetLastError());
        InternetCloseHandle(hInet);
        return result;
    }
    DWORD status = 0, statusLen = sizeof(status);
    if (!HttpQueryInfoA(hUrl, HTTP_QUERY_STATUS_CODE | HTTP_QUERY_FLAG_NUMBER,
                        &status, &statusLen, NULL) || status != 200) {
        ServerLog("FetchRemoteFile: HTTP %lu for %s", status, url.c_str());
        InternetCloseHandle(hUrl);
        InternetCloseHandle(hInet);
        return result;
    }

    char buf[8192];
    DWORD bytesRead = 0;
    while (InternetReadFile(hUrl, buf, sizeof(buf), &bytesRead) && bytesRead > 0)
        result.append(buf, bytesRead);

    InternetCloseHandle(hUrl);
    InternetCloseHandle(hInet);
    return result;
}

#else
#include <curl/curl.h>

static size_t curl_write_cb(char* ptr, size_t size, size_t nmemb, void* userdata) {
    static_cast<std::string*>(userdata)->append(ptr, size * nmemb);
    return size * nmemb;
}

static std::string FetchRemoteFile(const std::string& url) {
    ServerLog("Fetching: %s", url.c_str());
    std::string result;

    CURL* curl = curl_easy_init();
    if (!curl) {
        ServerLog("FetchRemoteFile: curl_easy_init failed");
        return result;
    }

    curl_easy_setopt(curl, CURLOPT_URL,            url.c_str());
    curl_easy_setopt(curl, CURLOPT_USERAGENT,      "LogViewer/1.0");
    curl_easy_setopt(curl, CURLOPT_NOSIGNAL,       1L);
    curl_easy_setopt(curl, CURLOPT_WRITEFUNCTION,  curl_write_cb);
    curl_easy_setopt(curl, CURLOPT_WRITEDATA,      &result);
    curl_easy_setopt(curl, CURLOPT_FOLLOWLOCATION, 1L);
    curl_easy_setopt(curl, CURLOPT_TIMEOUT,        10L);

    CURLcode res = curl_easy_perform(curl);
    if (res != CURLE_OK) {
        ServerLog("FetchRemoteFile: curl error: %s", curl_easy_strerror(res));
        result.clear();
    } else {
        long http_code = 0;
        curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &http_code);
        if (http_code != 200) {
            ServerLog("FetchRemoteFile: HTTP %ld for %s", http_code, url.c_str());
            result.clear();
        }
    }

    curl_easy_cleanup(curl);
    return result;
}
#endif

// =============================================================================
//  mogsData - startup GitHub sync with change detection
// =============================================================================
// In remote mode (default) the web app files and StellaSoraData tables are
// mirrored into "<exe dir>/mogsData" at startup. Each file's blob sha is stored
// in ".mogsdata.json"; on later startups the repo trees are compared and only
// changed/new files are re-fetched. Anything requested but not yet cached is
// fetched on demand and stored (lazy ssassets live under mogsData/ssassets).

static std::string g_mogs_data_dir;   // "<exe dir>/mogsData"
static const char* MOGS_CACHE_REL = ".mogsdata.json";

static std::string GetExeDir() {
#ifdef _WIN32
    char buf[MAX_PATH];
    DWORD n = GetModuleFileNameA(NULL, buf, sizeof(buf));
    std::string path = (n > 0) ? std::string(buf, n) : std::string();
    size_t sep = path.find_last_of("\\/");
    if (sep != std::string::npos) path.erase(sep + 1);
    return path;
#else
    char buf[4096];
    ssize_t n = readlink("/proc/self/exe", buf, sizeof(buf) - 1);
    if (n > 0) {
        buf[n] = '\0';
        std::string path(buf);
        size_t sep = path.find_last_of('/');
        if (sep != std::string::npos) path.erase(sep + 1);
        return path;
    }
    return std::string("./");
#endif
}

// Compare the executable itself with GitHub's release-asset digest, rather than
// the release tag: a release may update the DLL without changing the viewer.
static json ViewerIdentity() {
#ifdef _WIN32
    wchar_t path[32768];
    DWORD n = GetModuleFileNameW(NULL, path, static_cast<DWORD>(sizeof(path) / sizeof(path[0])));
    if (n == 0 || n >= sizeof(path) / sizeof(path[0])) return json::object();
    std::ifstream in(std::filesystem::path(std::wstring(path, n)), std::ios::binary);
    const char* asset = "log_viewer.exe";
#else
    std::ifstream in("/proc/self/exe", std::ios::binary);
    const char* asset = "log_viewer_linux";
#endif
    if (!in) return json::object();
    mg_sha256_ctx ctx;
    mg_sha256_init(&ctx);
    char buffer[65536];
    while (in.read(buffer, sizeof(buffer)) || in.gcount() > 0) {
        mg_sha256_update(&ctx, reinterpret_cast<const unsigned char*>(buffer), static_cast<size_t>(in.gcount()));
    }
    if (in.bad()) return json::object();
    unsigned char digest[32];
    mg_sha256_final(digest, &ctx);
    static const char hex[] = "0123456789abcdef";
    std::string hash;
    hash.reserve(64);
    for (unsigned char byte : digest) {
        hash += hex[byte >> 4];
        hash += hex[byte & 15];
    }
    return {{"asset", asset}, {"sha256", hash}};
}

#ifdef _WIN32
static json DllIdentity() {
    try {
        wchar_t appdata[MAX_PATH];
        if (SHGetFolderPathW(nullptr, CSIDL_LOCAL_APPDATA, nullptr, 0, appdata) != S_OK)
            return {{"status", "unknown"}};
        std::filesystem::path recordPath = std::filesystem::path(appdata) /
            L"Stella Sora Combat Logger" / L"logger-dll-path.json";
        const char* pathKey = "path_windows";
        std::error_code ec;
        auto recordSize = std::filesystem::file_size(recordPath, ec);
        if (ec || recordSize > 65536) return {{"status", "unknown"}};
        std::ifstream recordFile(recordPath, std::ios::binary);
        json record;
        recordFile >> record;
        const std::string asset = record.value("asset", "");
        const std::string path = record.value(pathKey, "");
        if ((asset != "stellaCombatLogger.dll" && asset != "stellaCombatLogger-Linux.dll") || path.empty())
            return {{"status", "unknown"}};
        auto dllPath = std::filesystem::u8path(path);
        auto size = std::filesystem::file_size(dllPath, ec);
        if (ec || size == 0 || size > 128 * 1024 * 1024)
            return {{"status", "unavailable"}};
        mg_sha256_ctx ctx;
        mg_sha256_init(&ctx);
        unsigned char buffer[65536];
        HANDLE file = CreateFileW(dllPath.c_str(), GENERIC_READ,
                                  FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                                  nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL | FILE_FLAG_SEQUENTIAL_SCAN, nullptr);
        if (file == INVALID_HANDLE_VALUE) return {{"status", "unavailable"}};
        DWORD count = 0;
        bool ok = true;
        for (;;) {
            if (!ReadFile(file, buffer, sizeof(buffer), &count, nullptr)) { ok = false; break; }
            if (!count) break;
            mg_sha256_update(&ctx, buffer, count);
        }
        CloseHandle(file);
        if (!ok) return {{"status", "unavailable"}};
        unsigned char digest[32];
        mg_sha256_final(digest, &ctx);
        static const char hex[] = "0123456789abcdef";
        std::string hash;
        hash.reserve(64);
        for (unsigned char byte : digest) {
            hash += hex[byte >> 4];
            hash += hex[byte & 15];
        }
        return {{"status", "ok"}, {"asset", asset}, {"sha256", hash}};
    } catch (...) {
        return {{"status", "unknown"}};
    }
}
#endif

static std::string UrlEncodePath(const std::string& s) {
    std::string out;
    out.reserve(s.size());
    for (unsigned char c : s) {
        if ((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') ||
            (c >= '0' && c <= '9') || c == '/' || c == '.' ||
            c == '_' || c == '-' || c == '~') {
            out += (char)c;
        } else if (c == ' ') {
            out += "%20";
        } else {
            char hex[4];
            snprintf(hex, sizeof(hex), "%%%02X", c);
            out += hex;
        }
    }
    return out;
}

static void EnsureParentDirs(const std::string& filepath) {
    std::filesystem::path parent = std::filesystem::path(filepath).parent_path();
    if (parent.empty()) return;
    std::error_code ec;
    std::filesystem::create_directories(parent, ec);
}

static bool WriteFile(const std::string& filepath, const std::string& content) {
    EnsureParentDirs(filepath);
    std::ofstream out(filepath, std::ios::binary);
    if (!out) return false;
    out.write(content.data(), (std::streamsize)content.size());
    return out.good();
}

// Request-time caching: write a fetched file into mogsData and log the save.
static void CacheToMogsData(const std::string& filepath, const std::string& content) {
    if (WriteFile(filepath, content))
        ServerLog("Cached %zu bytes -> %s", content.size(), filepath.c_str());
    else
        ServerLog("Cache write FAILED -> %s", filepath.c_str());
}

static bool FileExists(const std::string& filepath) {
    std::ifstream f(filepath, std::ios::binary);
    return f.good();
}

static std::string FetchRemoteFileRetry(const std::string& url, int attempts = 3) {
    std::string body;
    for (int i = 0; i < attempts; ++i) {
        body = FetchRemoteFile(url);
        if (!body.empty()) return body;
        if (i + 1 < attempts)
            std::this_thread::sleep_for(std::chrono::milliseconds(600 * (i + 1)));
    }
    return body;
}

struct RepoSource {
    const char* key;          // cache key, e.g. "AutumnVN/ss-data"
    const char* owner;
    const char* repo;
    const char* branch;
    const char* subdir;       // remote subtree to mirror ("" = whole repo)
    const char* local_root;   // local subfolder under mogsData ("" = mogsData root)
    bool        strip_subdir; // strip subdir prefix from local paths
    bool        is_app_files; // web app tree, skipped in -local mode
    const char* const* include; // null-terminated allow-list of remote paths (nullptr = whole subdir)
};

static bool InFileList(const char* const* list, const std::string& path) {
    for (const char* const* p = list; *p; ++p)
        if (path == *p) return true;
    return false;
}

// StellaSoraData files actually requested by the viewer:
//   root:                tableResolver.js:969,973,996
//   EN/bin:              tableResolver.js:970-995, Star Tower Tracker/app.js:120,123,
//                        Emblem Tracker/gem_viewer.html:461
//   EN/language/en_US:   tableResolver.js:970-995, Star Tower Tracker/app.js:90
static const char* const kStellaDataFiles[] = {
    "character.json",
    "disc.json",
    "item.json",
    "blitz.json",
    "EN/bin/HitDamage.json",
    "EN/bin/Skill.json",
    "EN/bin/Effect.json",
    "EN/bin/Item.json",
    "EN/bin/SubNoteSkill.json",
    "EN/bin/SubNoteSkillPromoteGroup.json",
    "EN/bin/AffinityLevel.json",
    "EN/bin/EffectValue.json",
    "EN/bin/TravelerDuelChallengeAffix.json",
    "EN/bin/Buff.json",
    "EN/bin/BuffValue.json",
    "EN/bin/Word.json",
    "EN/bin/Talent.json",
    "EN/bin/OnceAdditionalAttribute.json",
    "EN/bin/OnceAdditionalAttributeValue.json",
    "EN/bin/ScoreBossAbility.json",
    "EN/bin/Potential.json",
    "EN/bin/MonsterSkin.json",
    "EN/bin/MonsterManual.json",
    "EN/language/en_US/MonsterManual.json",
    "EN/bin/Disc.json",
    "EN/bin/MainSkill.json",
    "EN/bin/CharacterDes.json",
    "EN/bin/ScriptParameter.json",
    "EN/bin/ScriptParameterValue.json",
    "EN/bin/SecondarySkill.json",
    "EN/bin/DiscExtraAttribute.json",
    "EN/bin/DiscCompositeAttribute.json",
    "EN/bin/Attribute.json",
    "EN/bin/CharGemAttrValue.json",
    "EN/language/en_US/Skill.json",
    "EN/language/en_US/Item.json",
    "EN/language/en_US/SubNoteSkill.json",
    "EN/language/en_US/Word.json",
    "EN/language/en_US/Talent.json",
    "EN/language/en_US/ScoreBossAbility.json",
    "EN/language/en_US/TravelerDuelChallengeAffix.json",
    "EN/language/en_US/SecondarySkill.json",
    "EN/language/en_US/DiscIP.json",
    "EN/language/en_US/Character.json",
    "EN/language/en_US/CharacterArchiveBaseInfo.json",
    nullptr
};

static const char* const kColorDataFiles[] = {
    "Lua/Game/UI/Avg/_en/Preset/AvgCharacter.lua",
    nullptr
};

static const RepoSource kRepoSources[] = {
    { "MorphTheMoth/Stella-Sora-Combat-Logger",
      "MorphTheMoth", "Stella-Sora-Combat-Logger", "main",
      "Log Viewer", "", true, true, nullptr },
    { "AutumnVN/ss-data",
      "AutumnVN", "ss-data", "main",
      "EN", "data", false, false, kStellaDataFiles },
    { "MakoStar/ss-lua",
      "MakoStar", "ss-lua", "main",
      "Lua", "ss-lua", false, false, kColorDataFiles },
};

static bool SyncRepoSource(const RepoSource& src, json& cache) {
    const std::string apiUrl =
        "https://api.github.com/repos/" + std::string(src.owner) + "/" +
        std::string(src.repo) + "/git/trees/" + src.branch + "?recursive=1";

    std::string treeBody = FetchRemoteFile(apiUrl);
    if (treeBody.empty()) {
        ServerLog("Sync %s: could not reach GitHub, keeping cached files.", src.key);
        return false;
    }
    json tree;
    try { tree = json::parse(treeBody); } catch (...) {
        ServerLog("Sync %s: bad tree response, keeping cached files.", src.key);
        return false;
    }
    if (!tree.contains("tree") || !tree["tree"].is_array()) {
        ServerLog("Sync %s: tree response has no 'tree' array.", src.key);
        return false;
    }
    if (tree.value("truncated", false)) {
        ServerLog("Sync %s: GitHub tree is truncated, keeping cached files.", src.key);
        return false;
    }

    const std::string newTreeSha = tree.value("sha", "");
    json& srcCache = cache["sources"][src.key];
    if (!srcCache["files"].is_object())
        srcCache["files"] = json::object();
    const std::string oldTreeSha = srcCache.value("treeSha", "");

    const std::string prefix = std::string(src.subdir) + "/";
    std::map<std::string, std::string> remoteShas;
    for (const auto& e : tree["tree"]) {
        if (e.value("type", "") != "blob") continue;
        const std::string path = e.value("path", "");
        const bool allowed = src.include
            ? InFileList(src.include, path)
            : (!src.subdir[0] || path.compare(0, prefix.size(), prefix) == 0);
        if (allowed)
            remoteShas[path] = e.value("sha", "");
    }

    const auto localPathFor = [&](const std::string& remotePath) -> std::string {
        std::string localRel = remotePath;
        if (src.strip_subdir && src.subdir[0])
            localRel = remotePath.substr(prefix.size());
        std::string localPath = g_mogs_data_dir;
        if (src.local_root[0]) localPath += "/" + std::string(src.local_root);
        return localPath + "/" + localRel;
    };

    if (!oldTreeSha.empty() && oldTreeSha == newTreeSha) {
        // Fast path: nothing changed on GitHub. Still repair anything that
        // failed to download earlier (a 429/partial first sync leaves files
        // both uncached and missing on disk).
        int missingOnDisk = 0;
        for (const auto& [path, sha] : srcCache["files"].items()) {
            (void)sha;
            if (!FileExists(localPathFor(path))) ++missingOnDisk;
        }
        const size_t cached = srcCache["files"].size();
        const size_t expected = remoteShas.size();
        bool shasMatch = cached == expected;
        for (const auto& [path, sha] : remoteShas) {
            if (srcCache["files"].value(path, "") != sha) { shasMatch = false; break; }
        }
        if (missingOnDisk == 0 && shasMatch) {
            ServerLog("Sync %s: up to date (tree %s).",
                      src.key, newTreeSha.substr(0, 8).c_str());
            return true;
        }
        ServerLog("Sync %s: tree unchanged, %zu/%zu files cached, %d missing on disk; repairing.",
                  src.key, cached, expected, missingOnDisk);
    }

    struct Work { std::string path; std::string localPath; std::string url; std::string prevSha; };
    std::vector<Work> work;
    int skipped = 0;
    for (const auto& [path, sha] : remoteShas) {
        const std::string localPath = localPathFor(path);
        const std::string prev = srcCache["files"].value(path, "");
        if (!prev.empty() && prev == sha && FileExists(localPath)) { ++skipped; continue; }
        const std::string url = "https://raw.githubusercontent.com/" +
            std::string(src.owner) + "/" + std::string(src.repo) + "/" +
            src.branch + "/" + UrlEncodePath(path);
        work.push_back({ path, localPath, url, prev });
    }

    std::atomic<int> added{0}, updated{0}, failed{0};
    std::vector<std::pair<std::string, std::string>> done; // path -> sha
    {
        std::mutex idx_mtx;
        std::mutex res_mtx;
        size_t next = 0;
        auto worker = [&]() {
            for (;;) {
                size_t i;
                { std::lock_guard<std::mutex> lk(idx_mtx); i = next++; }
                if (i >= work.size()) break;
                std::string content = FetchRemoteFileRetry(work[i].url);
                if (content.empty()) { ++failed; continue; }
                if (!WriteFile(work[i].localPath, content)) { ++failed; continue; }
                { std::lock_guard<std::mutex> lk(res_mtx); done.push_back({ work[i].path, remoteShas[work[i].path] }); }
                if (work[i].prevSha.empty()) ++added; else ++updated;
            }
        };
        const unsigned nThreads = 6;
        std::vector<std::thread> threads;
        threads.reserve(nThreads);
        for (unsigned t = 0; t < nThreads; ++t) threads.emplace_back(worker);
        for (auto& th : threads) th.join();
    }
    for (const auto& [path, sha] : done)
        srcCache["files"][path] = sha;

    int removed = 0;
    if (srcCache.contains("files")) {
        for (auto it = srcCache["files"].begin(); it != srcCache["files"].end();) {
            if (!remoteShas.count(it.key())) {
                std::remove(localPathFor(it.key()).c_str());
                it = srcCache["files"].erase(it);
                ++removed;
            } else {
                ++it;
            }
        }
    }

    srcCache["treeSha"] = newTreeSha;
    ServerLog("Sync %s: +%d added, %d updated, %d removed, %d unchanged, %d failed.",
              src.key, added.load(), updated.load(), removed, skipped, failed.load());
    return true;
}

static void SyncMogsData(bool includeAppFiles = true) {
    std::error_code ec;
    std::filesystem::create_directories(g_mogs_data_dir, ec);

    const std::string cachePath = g_mogs_data_dir + "/" + MOGS_CACHE_REL;
    json cache;
    {
        std::ifstream in(cachePath);
        if (in.good()) {
            std::stringstream ss; ss << in.rdbuf();
            try { cache = json::parse(ss.str()); } catch (...) { cache = json::object(); }
        }
    }

    ServerLog("mogsData: checking for updates (tree compare + per-file blob shas)...");
    for (const auto& src : kRepoSources) {
        if (!includeAppFiles && src.is_app_files) continue;  // -local: skip web app tree
        SyncRepoSource(src, cache);
    }

    WriteFile(cachePath, cache.dump(2));
}

static json LoadCharacterColors() {
    std::ifstream in(g_mogs_data_dir + "/ss-lua/" + kColorDataFiles[0], std::ios::binary);
    if (!in) return json::object();
    const std::regex idPattern(R"re(^\s*id\s*=\s*"avg1_([0-9]+)")re");
    const std::regex colorPattern(R"re(^\s*name_bg_color\s*=\s*"(#[0-9a-fA-F]{6})")re");
    json colors = json::object();
    std::string line, id;
    std::smatch match;
    while (std::getline(in, line)) {
        const auto first = line.find_first_not_of(" \t\r");
        if (first != std::string::npos && line[first] == '{') id.clear();
        else if (std::regex_search(line, match, idPattern)) id = match[1].str();
        else if (!id.empty() && std::regex_search(line, match, colorPattern))
            colors[id] = match[1].str();
        else if (first != std::string::npos && line[first] == '}') id.clear();
    }
    return colors;
}

std::string GetDefaultLogPath() {
#ifdef _WIN32
    char path[MAX_PATH];
    if (SHGetFolderPathA(NULL, CSIDL_LOCAL_APPDATA, NULL, 0, path) == S_OK)
        return std::string(path) + "\\Stella Sora Combat Logger\\ss_jsonlog.txt";
    return std::string("ss_jsonlog.txt");
#else
    return "/dev/shm/StellaSoraLogger/ss_jsonlog.txt";
#endif
}

// =============================================================================
//  Line index - maps logical line numbers to byte offsets in LOG_FILE
// =============================================================================
std::mutex file_mutex;

struct LineIndex {
    // offsets[i] = byte offset where logical line i begins.
    // A "logical line" is any non-empty line that doesn't start with '='.
    std::vector<std::streampos> offsets;
    std::streampos              eof_offset = 0;
    bool                        valid      = false;
    // Fingerprint of the file's first bytes. A logger that truncates and
    // rewrites the log between two scans can end up at the same size (or
    // larger) than the old EOF, which the size check alone cannot see: the
    // index then keeps offsets from the previous file and reports a total
    // that no longer matches the bytes. If the head changes, rebuild.
    uint64_t                    head_hash  = 0;
    size_t                      head_size  = 0;
};

// FNV-1a over the first 128 bytes (plus the byte count, so a short file is
// distinguishable from a long one with the same prefix).
static uint64_t IndexHeadHash(std::ifstream& file, size_t limit = 128) {
    file.clear();
    file.seekg(0, std::ios::beg);
    char buf[128] = {0};
    file.read(buf, static_cast<std::streamsize>(limit));
    std::streamsize n = file.gcount();
    uint64_t h = 1469598103934665603ULL;
    for (std::streamsize i = 0; i < n; ++i) { h ^= (uint64_t)(unsigned char)buf[i]; h *= 1099511628211ULL; }
    h ^= (uint64_t)n; h *= 1099511628211ULL;
    file.clear();
    return h;
}

static LineIndex g_index;
static uint64_t g_liveRevision = 0;

// Full scan - only runs once (or after /clear). Holds file_mutex.
static void RebuildIndex(std::ifstream& file) {
    g_index.offsets.clear();
    g_index.valid = false;
    file.clear();
    file.seekg(0, std::ios::beg);
    std::string line;
    while (true) {
        std::streampos pos = file.tellg();
        if (!std::getline(file, line)) break;
        if (!line.empty() && line.back() == '\r') line.pop_back();
        if (line.empty() || line[0] == '=') continue;
        g_index.offsets.push_back(pos);
    }
    file.clear();
    file.seekg(0, std::ios::end);
    g_index.eof_offset = file.tellg();
    g_index.head_size  = std::min<size_t>(128, static_cast<size_t>(g_index.eof_offset));
    g_index.head_hash  = IndexHeadHash(file);
    g_index.valid = true;
    ++g_liveRevision;
}

// Cheap incremental scan - only reads bytes appended since last call. Holds file_mutex.
static void ExtendIndex(std::ifstream& file) {
    file.clear();
    file.seekg(0, std::ios::end);
    std::streampos current_eof = file.tellg();
    if (current_eof < g_index.eof_offset) {
        // File was truncated/recreated - rebuild from scratch.
        g_index.valid = false;
        g_index.offsets.clear();
        g_index.eof_offset = 0;
        return;
    }
    // Same size or bigger is not proof that the file is the same one: the
    // logger rewrites the log from scratch on a new battle, and the rewrite can
    // land at the old EOF or beyond. The head fingerprint catches that, and a
    // changed head means every offset above is stale.
    if (g_index.valid && IndexHeadHash(file, g_index.head_size) != g_index.head_hash) {
        g_index.valid = false;
        g_index.offsets.clear();
        g_index.eof_offset = 0;
        return;
    }
    if (current_eof == g_index.eof_offset) return;
    file.clear();
    file.seekg(g_index.eof_offset);
    std::string line;
    while (true) {
        std::streampos pos = file.tellg();
        if (!std::getline(file, line)) break;
        if (!line.empty() && line.back() == '\r') line.pop_back();
        if (line.empty() || line[0] == '=') continue;
        g_index.offsets.push_back(pos);
    }
    file.clear();
    file.seekg(0, std::ios::end);
    g_index.eof_offset = file.tellg();
    g_index.head_size  = std::min<size_t>(128, static_cast<size_t>(g_index.eof_offset));
    g_index.head_hash  = IndexHeadHash(file);
}

// Call after /clear so the next read triggers a fresh RebuildIndex.
static void InvalidateIndex() {
    std::lock_guard<std::mutex> lock(file_mutex);
    g_index.valid = false;
    g_index.offsets.clear();
    g_index.eof_offset = 0;
}

// Max logical lines delivered per read. The initial backlog of a large saved
// log is streamed in SSE frames (kSseFrameLines each) as the socket drains, so
// this cap only bounds how much we read from disk per call.
static const size_t kMaxEventsPerSseBatch = 10000;

// Raw NDJSON reader for the live log. Returns newline-joined logical lines from
// [after, after+maxLines) with no JSON parsing - the file content IS the wire
// format. `totalOut` receives the total logical line count and `nextAfterOut`
// receives after + lines read. A "logical line" is any non-empty line that
// doesn't start with '=' (matching the LineIndex semantics).
// After the first full scan the index is only extended by new bytes, and each
// poll jumps straight to `after` via seekg - no full-file scan.
std::string ReadRawLines(size_t after, size_t maxLines,
                         size_t* totalOut, size_t* nextAfterOut) {
    std::lock_guard<std::mutex> lock(file_mutex);

    std::ifstream file(LOG_FILE);
    if (!file.is_open()) {
        if (totalOut) *totalOut = 0;
        if (nextAfterOut) *nextAfterOut = after;
        return std::string();
    }

    if (!g_index.valid)
        RebuildIndex(file);
    else
        ExtendIndex(file);

    // ExtendIndex may have invalidated the index on truncation - rebuild if so.
    if (!g_index.valid) RebuildIndex(file);

    size_t total = g_index.offsets.size();
    std::string out;
    size_t nextAfter = after;
    if (after < total) {
        file.clear();
        file.seekg(g_index.offsets[after]);
        if (file.fail()) {
            // Index is stale (file was truncated externally). Rebuild next time.
            g_index.valid = false;
            g_index.offsets.clear();
            g_index.eof_offset = 0;
        } else {
            std::string line;
            size_t read = 0;
            while (read < maxLines && std::getline(file, line)) {
                if (!line.empty() && line.back() == '\r') line.pop_back();
                // Skip non-logical lines (headers/blank) here too: the line
                // index only counts logical lines, so counting them in `read`
                // would desync `after` from the index (and from the client's
                // own line count) - e.g. a log with a mid-file
                // "=== JSON log started ===" line (written at every logger
                // init) would hang the client's backlog detection forever.
                if (line.empty() || line[0] == '=') continue;
                out += line;
                out += '\n';
                ++read;
            }
            nextAfter = after + read;
        }
    } else {
        nextAfter = total;
    }
    if (totalOut) *totalOut = total;
    if (nextAfterOut) *nextAfterOut = nextAfter;
    return out;
}

// Cached line-offset indexes for saved (static) log files. Saved logs don't
// change on disk, so rebuilding the index on every 500ms SSE timer tick (a full
// multi-MB file scan) would be wasted work; the cache is invalidated by size or
// mtime changes. Guarded by file_mutex (single-threaded server anyway).
struct SavedLogIndex {
    std::vector<std::streampos> offsets;
    std::filesystem::file_time_type mtime{};
    uintmax_t size = 0;
    bool valid = false;
};
static std::map<std::string, SavedLogIndex> g_saved_index_cache;

// Builds (or returns the cached) line-offset index for a saved log file.
// Scans from the stream's current position to EOF. Returns nullptr on error.
static const SavedLogIndex* GetSavedLogIndex(const std::string& path,
                                             std::ifstream& file) {
    try {
        auto mtime = std::filesystem::last_write_time(path);
        uintmax_t size = std::filesystem::file_size(path);
        auto it = g_saved_index_cache.find(path);
        if (it != g_saved_index_cache.end() && it->second.valid &&
            it->second.size == size && it->second.mtime == mtime)
            return &it->second;

        SavedLogIndex idx;
        idx.mtime = mtime;
        idx.size = size;
        std::string line;
        while (true) {
            std::streampos pos = file.tellg();
            if (!std::getline(file, line)) break;
            if (!line.empty() && line.back() == '\r') line.pop_back();
            if (line.empty() || line[0] == '=') continue;
            idx.offsets.push_back(pos);
        }
        idx.valid = true;
        g_saved_index_cache[path] = std::move(idx);
        return &g_saved_index_cache[path];
    } catch (...) {
        return nullptr;
    }
}

// Like ReadRawLines but for a saved (static) file, using a cached line index so
// it can seekg directly to `after` without scanning from the top each call.
std::string ReadRawLinesFrom(const std::string& path, size_t after,
                             size_t maxLines, size_t* totalOut,
                             size_t* nextAfterOut) {
    std::lock_guard<std::mutex> lock(file_mutex);
    std::ifstream file(path);
    if (!file.is_open()) {
        if (totalOut) *totalOut = 0;
        if (nextAfterOut) *nextAfterOut = after;
        return std::string();
    }

    const SavedLogIndex* idx = GetSavedLogIndex(path, file);
    size_t total = idx ? idx->offsets.size() : 0;
    std::string out;
    size_t nextAfter = after;
    if (idx && after < total) {
        file.clear();
        file.seekg(idx->offsets[after]);
        if (!file.fail()) {
            std::string line;
            size_t read = 0;
            while (read < maxLines && std::getline(file, line)) {
                if (!line.empty() && line.back() == '\r') line.pop_back();
                // Same non-logical skip as ReadRawLines - keep `after` in
                // lockstep with the saved-log line index.
                if (line.empty() || line[0] == '=') continue;
                out += line;
                out += '\n';
                ++read;
            }
            nextAfter = after + read;
        }
    } else if (idx) {
        nextAfter = total;
    }
    if (totalOut) *totalOut = total;
    if (nextAfterOut) *nextAfterOut = nextAfter;
    return out;
}

// =============================================================================
//  Helpers
// =============================================================================
static std::string MgStrToStd(struct mg_str s) {
    return s.buf ? std::string(s.buf, s.len) : std::string();
}

static std::string RemoteAddr(struct mg_connection* c) {
    char buf[64] = {};
    if (c->rem.is_ip6) {
        const uint8_t* b = c->rem.addr.ip;
        snprintf(buf, sizeof(buf),
            "[%02x%02x:%02x%02x:%02x%02x:%02x%02x:%02x%02x:%02x%02x:%02x%02x:%02x%02x]:%u",
            b[0],b[1],b[2],b[3],b[4],b[5],b[6],b[7],
            b[8],b[9],b[10],b[11],b[12],b[13],b[14],b[15],
            static_cast<unsigned>(mg_ntohs(c->rem.port)));
    } else {
        const uint8_t* b = c->rem.addr.ip;
        snprintf(buf, sizeof(buf), "%u.%u.%u.%u:%u",
            b[0], b[1], b[2], b[3],
            static_cast<unsigned>(mg_ntohs(c->rem.port)));
    }
    return std::string(buf);
}

// =============================================================================
//  Saved logs helpers
// =============================================================================

// Returns the "saved logs" folder path, always sibling to LOG_FILE,
// unless g_saved_logs_dir was set explicitly (when a directory was passed).
static std::string SavedLogsDir() {
    if (!g_saved_logs_dir.empty())
        return g_saved_logs_dir;
#ifdef _WIN32
    size_t sep = LOG_FILE.find_last_of("\\/");
#else
    size_t sep = LOG_FILE.find_last_of('/');
#endif
    std::string base = (sep != std::string::npos) ? LOG_FILE.substr(0, sep + 1) : "";
    return base + "saved logs";
}

static bool EnsureSavedLogsDir() {
    std::string dir = SavedLogsDir();
#ifdef _WIN32
    DWORD attr = GetFileAttributesA(dir.c_str());
    if (attr == INVALID_FILE_ATTRIBUTES)
        return CreateDirectoryA(dir.c_str(), NULL) != 0;
    return (attr & FILE_ATTRIBUTE_DIRECTORY) != 0;
#else
    struct stat st;
    if (stat(dir.c_str(), &st) == 0)
        return S_ISDIR(st.st_mode);
    return mkdir(dir.c_str(), 0755) == 0;
#endif
}

static std::string SavedLogCompactPath(const std::string& name) {
#ifdef _WIN32
    return SavedLogsDir() + "\\" + name + ".sslog.gz";
#else
    return SavedLogsDir() + "/" + name + ".sslog.gz";
#endif
}

static std::string SavedLogLegacyPath(const std::string& name) {
#ifdef _WIN32
    return SavedLogsDir() + "\\" + name + ".txt";
#else
    return SavedLogsDir() + "/" + name + ".txt";
#endif
}

static bool FileExistsReadable(const std::string& path) {
    std::ifstream f(path, std::ios::binary);
    return f.good();
}

static std::string ResolveSavedLogPath(const std::string& name, bool& isCompact) {
    std::string compact = SavedLogCompactPath(name);
    if (FileExistsReadable(compact)) { isCompact = true; return compact; }
    std::string legacy = SavedLogLegacyPath(name);
    if (FileExistsReadable(legacy)) { isCompact = false; return legacy; }
    isCompact = false;
    return "";
}

// Sanitise the name: strip path separators and dots that could escape the dir.
static std::string SanitiseName(const std::string& raw) {
    std::string out;
    out.reserve(raw.size());
    for (char ch : raw) {
        if (ch == '/' || ch == '\\' || ch == '.' || ch == ':') continue;
        out += ch;
    }
    return out;
}

static ValueSnapshotStore g_value_snapshots;

static bool LoadStellaDataJsonFile(const std::string& relative, json& out) {
    std::string base = g_stella_data_dir.empty()
        ? (g_mogs_data_dir + "/data") : g_stella_data_dir;
    std::string filepath = base + "/" + relative;
    std::string body;
    {
        std::ifstream f(filepath, std::ios::binary);
        if (f.good()) {
            std::stringstream ss;
            ss << f.rdbuf();
            body = ss.str();
        }
    }
    if (body.empty() && g_stella_data_dir.empty()) {
        body = FetchRemoteFile(std::string(STELLA_DATA_REMOTE_BASE) + relative);
        if (!body.empty()) CacheToMogsData(filepath, body);
    }
    if (body.empty()) return false;
    try {
        out = json::parse(body);
        return out.is_object();
    } catch (...) {
        return false;
    }
}

static void InitValueSnapshots() {
    g_value_snapshots.configure(
        [](const std::string& rel, json& out) { return LoadStellaDataJsonFile(rel, out); },
        [](const std::string& msg) { ServerLog("%s", msg.c_str()); }
    );
}

static std::atomic<bool> g_cache_bust_busy{false};

static void InvalidateInMemoryCaches() {
    g_value_snapshots.invalidate();
    std::lock_guard<std::mutex> lk(file_mutex);
    g_saved_index_cache.clear();
}

static uintmax_t BustMogsDataCache(const std::string& scope, bool resync, bool& outResynced) {
    outResynced = false;
    uintmax_t removed = 0;
    std::error_code ec;

    auto removeSubpath = [&](const std::filesystem::path& p) {
        if (std::filesystem::exists(p, ec)) {
            uintmax_t n = std::filesystem::remove_all(p, ec);
            if (!ec && n != static_cast<uintmax_t>(-1)) removed += n;
        }
    };

    auto stripCacheKeys = [&](const std::vector<std::string>& keys) {
        if (g_mogs_data_dir.empty()) return;
        std::string cachePath = g_mogs_data_dir + "/" + MOGS_CACHE_REL;
        json cache;
        {
            std::ifstream in(cachePath);
            if (!in.good()) return;
            std::stringstream ss; ss << in.rdbuf();
            try { cache = json::parse(ss.str()); } catch (...) { return; }
        }
        if (cache.contains("sources") && cache["sources"].is_object()) {
            for (const auto& k : keys) cache["sources"].erase(k);
            WriteFile(cachePath, cache.dump(2));
        }
    };

    if (!g_mogs_data_dir.empty() && std::filesystem::exists(g_mogs_data_dir, ec)) {
        std::filesystem::path root(g_mogs_data_dir);
        if (scope == "all") {
            for (const auto& entry : std::filesystem::directory_iterator(root, ec)) {
                uintmax_t n = std::filesystem::remove_all(entry.path(), ec);
                if (!ec && n != static_cast<uintmax_t>(-1)) removed += n;
            }
        } else if (scope == "data") {
            removeSubpath(root / "data");
            removeSubpath(root / "ss-lua");
            stripCacheKeys({ "AutumnVN/ss-data", "AutumnVN/StellaSoraData", "MakoStar/ss-lua" });
        } else if (scope == "assets") {
            removeSubpath(root / "ssassets");
        } else if (scope == "app") {
            for (const auto& entry : std::filesystem::directory_iterator(root, ec)) {
                std::string name = entry.path().filename().string();
                if (name == "data" || name == "ss-lua" || name == "ssassets" || name == MOGS_CACHE_REL)
                    continue;
                uintmax_t n = std::filesystem::remove_all(entry.path(), ec);
                if (!ec && n != static_cast<uintmax_t>(-1)) removed += n;
            }
            stripCacheKeys({ "MorphTheMoth/Stella-Sora-Combat-Logger" });
        }
    }

    if (scope == "all" || scope == "data") {
        InvalidateInMemoryCaches();
    }

    if (resync && scope != "assets" && !(g_local_mode && scope == "app")) {
        bool syncApp = !g_local_mode && (scope == "all" || scope == "app");
        SyncMogsData(syncApp);
        if (syncApp) {
            ScanStaticFolder(g_mogs_data_dir);
        }
        outResynced = true;
    }

    return removed;
}

// =============================================================================
//  Compacted saved-log builder (sslog-v1): deduplicates repeating Hit snapshots
//  into content-addressed pools before gzip compression.
// =============================================================================
struct JsonPool {
    json items = json::array();
    std::unordered_map<std::string, int> index;

    int intern(const json& val) {
        std::string key = val.dump();
        auto it = index.find(key);
        if (it != index.end()) return it->second;
        int id = static_cast<int>(items.size());
        index.emplace(std::move(key), id);
        items.push_back(val);
        return id;
    }
};

static json EncodeSparseStats(const json& statsObj) {
    json out = json::array();
    auto it = statsObj.find("attrs");
    if (it == statsObj.end() || !it->is_array()) return out;
    const auto& arr = *it;
    for (size_t i = 0; i < arr.size(); ++i) {
        const auto& a = arr[i];
        if (!a.is_object() || a.empty()) continue;
        if (a.contains("limPct")) {
            // Rare legacy/extra key - keep verbatim object
            out.push_back(a);
            continue;
        }
        int id = a.value("id", static_cast<int>(i));
        json row = json::array();
        row.push_back(id);
        row.push_back(a.contains("origin") ? a["origin"] : json(0));
        row.push_back(a.contains("base")   ? a["base"]   : json(0));
        row.push_back(a.contains("pct")    ? a["pct"]    : json(0));
        row.push_back(a.contains("abs")    ? a["abs"]    : json(0));
        out.push_back(std::move(row));
    }
    return out;
}

static json EncodeBuffList(const json& buffObj) {
    json out = json::array();
    auto it = buffObj.find("buffs");
    if (it == buffObj.end() || !it->is_array()) return out;
    for (const auto& b : *it) {
        if (!b.is_object()) continue;
        json row = json::array();
        row.push_back(b.value("configId", 0));
        row.push_back(b.value("stacks", 0));
        row.push_back(b.contains("totalTime") ? b["totalTime"] : json(0));
        row.push_back(b.contains("leftTime")  ? b["leftTime"]  : json(0));
        out.push_back(std::move(row));
    }
    return out;
}

static bool TryPackDamageParams(const json& dp, json& outArr) {
    static constexpr const char* kKeys[20] = {
        "skillLevel", "isCrit", "isDot", "hudColor",
        "skillPercentAmend", "talentGroupPercentAmend",
        "skillAbsAmend", "talentGroupAbsAmend",
        "perkIntensityRatio", "slotDmgRatio",
        "fromEE", "erAmend", "defAmend",
        "rcdSlotDmgRatio", "toEERCD", "skillIntensityRatio",
        "toughnessBrokenDmgRatio", "critRatio", "envAmendRatio",
        "finalDamage"
    };
    if (!dp.is_object() || dp.size() != 20) return false;
    json arr = json::array();
    for (int i = 0; i < 20; ++i) {
        auto it = dp.find(kKeys[i]);
        if (it == dp.end()) return false;
        if (i == 1 || i == 2) {
            arr.push_back(it->is_boolean() ? (it->get<bool>() ? 1 : 0) : it->get<int>());
        } else {
            arr.push_back(*it);
        }
    }
    outArr = std::move(arr);
    return true;
}

// Compacts an NDJSON log file into sslog-v1 + gzip and writes it to dstPath.
static bool CompactLogFile(const std::string& srcPath, const std::string& dstPath,
                           const std::string& label,
                           size_t& outRawBytes, size_t& outGzBytes,
                           std::string& errMsg) {
    outRawBytes = 0;
    outGzBytes = 0;

    std::ifstream src(srcPath, std::ios::binary);
    if (!src.is_open()) { errMsg = "source log not readable"; return false; }

    src.seekg(0, std::ios::end);
    std::streamoff fileSize = src.tellg();
    if (fileSize > 0) outRawBytes = static_cast<size_t>(fileSize);
    src.seekg(0, std::ios::beg);

    JsonPool hcPool, stPool, spPool, efPool, efLPool, adPool, adLPool, bfPool;
    json events = json::array();

    auto internEffectList = [&](const json& effObj) -> int {
        json listEntry = json::array();
        listEntry.push_back(effObj.value("liveCount", 0));
        json efIds = json::array();
        auto it = effObj.find("effects");
        if (it != effObj.end() && it->is_array()) {
            for (const auto& e : *it) efIds.push_back(efPool.intern(e));
        }
        listEntry.push_back(std::move(efIds));
        auto tit = effObj.find("timeTriggerEffects");
        if (tit != effObj.end() && tit->is_array() && !tit->empty()) {
            listEntry.push_back(*tit);
        }
        return efLPool.intern(listEntry);
    };

    auto internAttrDict = [&](const json& adArr) -> int {
        json ids = json::array();
        if (adArr.is_array()) {
            for (const auto& item : adArr) ids.push_back(adPool.intern(item));
        }
        return adLPool.intern(ids);
    };

    std::string line;
    while (std::getline(src, line)) {
        if (!line.empty() && line.back() == '\r') line.pop_back();
        if (line.empty() || line[0] == '=') continue;
        json ev;
        try { ev = json::parse(line); } catch (...) { continue; }

        if (ev.is_object() && ev.value("Type", "") == "Hit") {
            if (auto it = ev.find("HitConfig"); it != ev.end()) {
                ev["_hc"] = hcPool.intern(*it);
                ev.erase(it);
            }
            if (auto it = ev.find("AttackerStats"); it != ev.end()) {
                ev["_as"] = stPool.intern(EncodeSparseStats(*it));
                ev.erase(it);
            }
            if (auto it = ev.find("DefenderStats"); it != ev.end()) {
                ev["_ds"] = stPool.intern(EncodeSparseStats(*it));
                ev.erase(it);
            }
            if (auto it = ev.find("AttackerSpecial"); it != ev.end()) {
                if (it->contains("specialAttrs"))
                    ev["_asp"] = spPool.intern((*it)["specialAttrs"]);
                ev.erase(it);
            }
            if (auto it = ev.find("DefenderSpecial"); it != ev.end()) {
                if (it->contains("specialAttrs"))
                    ev["_dsp"] = spPool.intern((*it)["specialAttrs"]);
                ev.erase(it);
            }
            if (auto it = ev.find("AttackerEffects"); it != ev.end()) {
                ev["_ae"] = internEffectList(*it);
                ev.erase(it);
            }
            if (auto it = ev.find("DefenderEffects"); it != ev.end()) {
                ev["_de"] = internEffectList(*it);
                ev.erase(it);
            }
            if (auto it = ev.find("AttackerAttrDict"); it != ev.end()) {
                ev["_aad"] = internAttrDict(*it);
                ev.erase(it);
            }
            if (auto it = ev.find("DefenderAttrDict"); it != ev.end()) {
                ev["_dad"] = internAttrDict(*it);
                ev.erase(it);
            }
            if (auto it = ev.find("AttackerBuffs"); it != ev.end()) {
                ev["_ab"] = bfPool.intern(EncodeBuffList(*it));
                ev.erase(it);
            }
            if (auto it = ev.find("DefenderBuffs"); it != ev.end()) {
                ev["_db"] = bfPool.intern(EncodeBuffList(*it));
                ev.erase(it);
            }
            if (auto it = ev.find("DamageParams"); it != ev.end()) {
                json packed;
                if (TryPackDamageParams(*it, packed)) {
                    ev["_dp"] = std::move(packed);
                    ev.erase(it);
                }
            }
        }
        events.push_back(std::move(ev));
    }

    json doc;
    doc["format"] = "sslog-v1";
    doc["pools"] = {
        {"hc",  std::move(hcPool.items)},
        {"st",  std::move(stPool.items)},
        {"sp",  std::move(spPool.items)},
        {"ef",  std::move(efPool.items)},
        {"efL", std::move(efLPool.items)},
        {"ad",  std::move(adPool.items)},
        {"adL", std::move(adLPool.items)},
        {"bf",  std::move(bfPool.items)},
    };
    doc["events"] = std::move(events);

    json snap;
    if (g_value_snapshots.buildForDoc(doc, snap)) {
        doc["valueSnapshot"] = std::move(snap);
    }

    std::string compactJson = doc.dump();
    std::string gzBytes = gzip_util::Compress(compactJson);
    outGzBytes = gzBytes.size();

    {
        std::lock_guard<std::mutex> ioLk(g_value_snapshots.ioMutex());
        if (!ValueSnapshotStore::writeFileAtomic(dstPath, gzBytes, errMsg)) return false;
    }

    ServerLog("Compacted log '%s': %zu KB raw -> %zu KB dedup -> %zu KB gzip",
              label.c_str(), outRawBytes / 1024, compactJson.size() / 1024, outGzBytes / 1024);
    return true;
}

// Reads the current NDJSON log file, compacts it into sslog-v1, gzips it,
// and writes to "saved logs/<name>.sslog.gz".
static bool SaveCurrentLog(const std::string& name, std::string& errMsg) {
    if (name.empty()) { errMsg = "empty name"; return false; }
    if (!EnsureSavedLogsDir()) { errMsg = "could not create saved logs folder"; return false; }
    size_t rawBytes = 0, gzBytes = 0;
    return CompactLogFile(LOG_FILE, SavedLogCompactPath(name), name, rawBytes, gzBytes, errMsg);
}

static bool CompressLegacySavedLog(const std::string& name,
                                   size_t& outBefore, size_t& outAfter,
                                   std::string& errMsg) {
    if (name.empty()) { errMsg = "empty name"; return false; }
    std::string legacyPath = SavedLogLegacyPath(name);
    if (!FileExistsReadable(legacyPath)) { errMsg = "legacy log not found"; return false; }
    std::string compactPath = SavedLogCompactPath(name);
    if (!CompactLogFile(legacyPath, compactPath, name, outBefore, outAfter, errMsg))
        return false;
    // Only remove the original .txt once the .sslog.gz is safely on disk
    std::remove(legacyPath.c_str());
    {
        std::lock_guard<std::mutex> lk(file_mutex);
        g_saved_index_cache.erase(legacyPath);
    }
    return true;
}

static size_t FileSizeBytes(const std::string& path) {
    std::ifstream f(path, std::ios::binary | std::ios::ate);
    if (!f.is_open()) return 0;
    std::streamoff sz = f.tellg();
    return sz > 0 ? static_cast<size_t>(sz) : 0;
}

// =============================================================================
//  RawByteTailer - tracks byte offset for raw-text log files
// =============================================================================
class RawByteTailer {
public:
    RawByteTailer() {}
    explicit RawByteTailer(const std::string& path) : m_path(path) {}

    void setPath(const std::string& path) { m_path = path; }
    const std::string& path() const { return m_path; }
    bool isConfigured() const { return !m_path.empty(); }

    struct TailResult {
        std::string text;
        size_t nextOffset = 0;
        size_t totalSize  = 0;
    };

    TailResult tail(size_t after) {
        std::lock_guard<std::mutex> lock(m_mutex);
        TailResult r;
        r.nextOffset = after;

        std::ifstream file(m_path, std::ios::binary | std::ios::ate);
        if (!file.is_open()) return r;

        r.totalSize = static_cast<size_t>(file.tellg());
        if (r.totalSize < after) {
            // Client offset is past EOF. That is usually a small overshoot
            // (e.g. encoding drift), not a truncated log: rewinding to 0
            // would re-stream - and the tracker would duplicate - the whole
            // file. Only rewind on a large shortfall (real truncation);
            // otherwise clamp to EOF and wait for genuinely new bytes.
            if (after - r.totalSize > 1024 * 1024) {
                r.nextOffset = 0;
                r.totalSize = 0;
                return r;
            }
            r.nextOffset = r.totalSize;
            return r;
        }

        size_t bytes = r.totalSize - after;
        if (after == 0 && bytes > 1024 * 1024)  bytes = 1024 * 1024;
        else if (after > 0 && bytes > 256 * 1024) bytes = 256 * 1024;

        file.seekg(static_cast<std::streamoff>(after));
        r.text.resize(bytes);
        file.read(&r.text[0], bytes);
        r.text.resize(static_cast<size_t>(file.gcount()));
        r.nextOffset = after + r.text.size();
        return r;
    }

private:
    std::string m_path;
    std::mutex m_mutex;
};

static RawByteTailer g_emblem_tailer;
static RawByteTailer g_ascension_tailer;

// =============================================================================
//  SSE client tracking
// =============================================================================
enum SseLogType { SSE_MAIN = 0, SSE_EMBLEM = 1, SSE_ASCENSION = 2 };

struct SseClient {
    struct mg_connection* conn;
    SseLogType type;
    size_t lastOffset;
    std::string savedLogPath;  // empty = live log; non-empty = read from this path
};

static std::vector<SseClient> g_sse_clients;

static void RemoveSseClient(struct mg_connection* c) {
    auto it = std::remove_if(g_sse_clients.begin(), g_sse_clients.end(),
        [c](const SseClient& sc) { return sc.conn == c; });
    g_sse_clients.erase(it, g_sse_clients.end());
}

static void sendSseHeartbeat(struct mg_connection* c) {
    mg_send(c, ": heartbeat\n\n", 13);
}

static void sendRawTextSse(struct mg_connection* c, const std::string& text) {
    std::string frame;
    std::istringstream iss(text);
    std::string line;
    while (std::getline(iss, line))
        frame += "data: " + line + "\n";
    frame += "\n";
    mg_send(c, frame.c_str(), frame.size());
}

static void sendJsonSse(struct mg_connection* c, const json& j) {
    std::string payload = j.dump();
    std::string frame = "data: " + payload + "\n\n";
    mg_send(c, frame.c_str(), frame.size());
}

static const char SSE_HEADERS[] =
    "HTTP/1.1 200 OK\r\n"
    "Content-Type: text/event-stream\r\n"
    "Cache-Control: no-cache\r\n"
    "Connection: keep-alive\r\n"
    "\r\n";

// Bodies larger than this are streamed to the client in small chunks instead
// of being buffered into mongoose's send queue in one giant mg_send() call.
// Buffering a 30-40MB payload at once makes mongoose shift the whole buffer
// on every partial socket write (mg_iobuf_del memmove), which turns a local
// transfer into a minutes-long O(n^2) slog. Streaming keeps c->send bounded.
static const size_t kStreamThresholdBytes = 1 << 20;  // 1 MB

// How much data we hand to mongoose's send queue per poll/write cycle. This is
// the steady-state in-flight budget per cycle, so it is sized well above the
// MG_IO_SIZE used by mongoose's own file-streaming path: the kernel socket
// buffer is now large (SO_SNDBUF in setsockopts), and bigger chunks let each
// poll cycle move much more data without triggering the O(n^2) buffer shifts
// that plagued the single-giant-mg_send approach.
static const size_t kStreamChunkBytes = 256 * 1024;  // 256 KB

// The initial backlog of a large log is split into SSE frames of this many raw
// lines each. Each frame is delivered to the browser as its own SSE message, so
// the client can parse and render that batch while the next frame is still in
// flight (progressive loading) instead of waiting for the whole multi-MB blob.
static const size_t kSseFrameLines = 1000;

// SSE meta frame: tells the client the server's total logical line count. The
// client uses it to detect a truncated/cleared server log and to know when the
// initial backlog has fully arrived.
static std::string BuildMetaFrame(size_t total) {
    return "event: meta\ndata: {\"total\":" + std::to_string(total)
        + ",\"revision\":" + std::to_string(g_liveRevision) + "}\n\n";
}

// Wraps newline-joined raw log lines into one `event: log` SSE message.
static std::string BuildLogFrame(const std::string& rawLines) {
    std::string frame = "event: log\n";
    size_t pos = 0;
    while (pos < rawLines.size()) {
        size_t nl = rawLines.find('\n', pos);
        size_t end = (nl == std::string::npos) ? rawLines.size() : nl;
        frame += "data: ";
        frame.append(rawLines, pos, end - pos);
        frame += '\n';
        pos = end + 1;
    }
    frame += '\n';
    return frame;
}

// Splits newline-joined raw log lines into whole `event: log` SSE frames of
// kSseFrameLines lines each, so the client parses and renders each batch while
// the next is still in flight.
static void SplitLogFrames(const std::string& raw, std::vector<std::string>* out) {
    size_t lineStart = 0;
    size_t lineCount = 0;
    for (size_t pos = 0; pos <= raw.size(); pos++) {
        if (pos == raw.size() || raw[pos] == '\n') {
            if (++lineCount >= kSseFrameLines) {
                out->push_back(BuildLogFrame(raw.substr(lineStart, pos - lineStart + 1)));
                lineStart = pos + 1;
                lineCount = 0;
            }
        }
    }
    if (lineStart < raw.size())
        out->push_back(BuildLogFrame(raw.substr(lineStart)));
}

// A response queued for streaming to a connection. `frames` holds whole SSE
// messages (or a single body) that the pump hands to the socket in bounded
// chunks as it drains, keeping the mongoose send buffer small.
// `clearIsRespOnDone` mirrors mg_http_reply: for a normal HTTP response we must
// clear c->is_resp when the body is fully handed to mongoose so the HTTP state
// machine can accept the next request; for an SSE stream the response never
// completes, so it stays set.
struct PendingBody {
    std::vector<std::string> frames;
    size_t frameIdx = 0;
    size_t framePos = 0;
    bool clearIsRespOnDone = true;
};

static std::map<struct mg_connection*, PendingBody> g_pending_body;

// Queue a single body (e.g. a /api/log response) to be streamed to `c`.
static void StreamBodyToClient(struct mg_connection* c, std::string body,
                               bool clearIsRespOnDone = true) {
    g_pending_body[c] = PendingBody{{std::move(body)}, 0, 0, clearIsRespOnDone};
}

// Queue a sequence of SSE frames (e.g. the initial backlog of a big log) to be
// streamed to `c` in order, so the client receives them as separate SSE
// messages and can render each batch progressively.
static void StreamFramesToClient(struct mg_connection* c,
                                 std::vector<std::string> frames,
                                 bool clearIsRespOnDone = true) {
    g_pending_body[c] = PendingBody{std::move(frames), 0, 0, clearIsRespOnDone};
}

// Called on every MG_EV_POLL / MG_EV_WRITE. Tops up the connection's send
// buffer with the next chunk of a pending body/frame, but only when the buffer
// has drained below kStreamChunkBytes (same rate-limiting approach mongoose
// uses for static files in static_cb). Removing bytes from the buffer front
// after each partial write is then a bounded memmove instead of a multi-MB one.
static void PumpPendingBody(struct mg_connection* c) {
    auto it = g_pending_body.find(c);
    if (it == g_pending_body.end()) return;
    PendingBody& pb = it->second;

    if (pb.frameIdx >= pb.frames.size()) {
        if (pb.clearIsRespOnDone) {
            c->is_resp = 0;
            g_pending_body.erase(it);
            return;
        }
        // SSE stream queue drained. For a main-log client still inside its
        // initial backlog, read the next batch from disk and keep the pipe
        // full at socket-drain pace instead of idling until the next
        // sse_timer_cb tick (500 ms) - the backlog then streams continuously
        // and the client parses each frame as it arrives.
        SseClient* sc = nullptr;
        for (auto& cl : g_sse_clients)
            if (cl.conn == c) { sc = &cl; break; }
        if (sc && sc->type == SSE_MAIN) {
            size_t total = 0, nextAfter = sc->lastOffset;
            std::string raw = sc->savedLogPath.empty()
                ? ReadRawLines(sc->lastOffset, kMaxEventsPerSseBatch, &total, &nextAfter)
                : ReadRawLinesFrom(sc->savedLogPath, sc->lastOffset, kMaxEventsPerSseBatch, &total, &nextAfter);
            if (nextAfter > sc->lastOffset) {
                sc->lastOffset = nextAfter;
                std::vector<std::string> frames;
                frames.push_back(BuildMetaFrame(total));
                SplitLogFrames(raw, &frames);
                pb.frames = std::move(frames);
                pb.frameIdx = 0;
                pb.framePos = 0;
                // fall through to the fill loop below
            } else {
                g_pending_body.erase(it);   // backlog fully delivered - timer takes over
                return;
            }
        } else {
            g_pending_body.erase(it);
            return;
        }
    }
    if (c->send.size < kStreamChunkBytes) mg_iobuf_resize(&c->send, kStreamChunkBytes);
    size_t space = std::min(c->send.size - c->send.len, kStreamChunkBytes);
    if (space == 0) return;  // Socket not draining; try again next poll
    while (space > 0 && pb.frameIdx < pb.frames.size()) {
        const std::string& frame = pb.frames[pb.frameIdx];
        size_t avail = frame.size() - pb.framePos;
        if (avail == 0) {
            pb.frameIdx++;
            pb.framePos = 0;
            continue;
        }
        size_t n = std::min(space, avail);
        mg_send(c, frame.data() + pb.framePos, n);
        pb.framePos += n;
        space -= n;
        if (pb.framePos >= frame.size()) {
            pb.frameIdx++;
            pb.framePos = 0;
        }
    }
}

static void sse_timer_cb(void* arg) {
    for (size_t i = 0; i < g_sse_clients.size(); ) {
        auto& client = g_sse_clients[i];
        bool advance = true;

        // While the initial backlog is being streamed by the pump, the timer
        // must not write to the connection: a heartbeat/meta frame landing
        // between the pump's chunks would inject a "\n\n" boundary inside an
        // in-flight SSE message and corrupt the framing. The pump's data keeps
        // the connection alive, so skipping a few ticks is harmless.
        if (g_pending_body.count(client.conn)) {
            if (advance) ++i;
            continue;
        }

        if (client.type == SSE_EMBLEM && g_emblem_tailer.isConfigured()) {
            auto r = g_emblem_tailer.tail(client.lastOffset);
            if (r.nextOffset > client.lastOffset) {
                sendRawTextSse(client.conn, r.text);
                client.lastOffset = r.nextOffset;
            } else {
                sendSseHeartbeat(client.conn);
            }
        } else if (client.type == SSE_ASCENSION && g_ascension_tailer.isConfigured()) {
            auto r = g_ascension_tailer.tail(client.lastOffset);
            if (r.nextOffset > client.lastOffset) {
                sendRawTextSse(client.conn, r.text);
                client.lastOffset = r.nextOffset;
            } else {
                sendSseHeartbeat(client.conn);
            }
        } else if (client.type == SSE_MAIN) {
            size_t total = 0, nextAfter = client.lastOffset;
            std::string raw = client.savedLogPath.empty()
                ? ReadRawLines(client.lastOffset, kMaxEventsPerSseBatch, &total, &nextAfter)
                : ReadRawLinesFrom(client.savedLogPath, client.lastOffset, kMaxEventsPerSseBatch, &total, &nextAfter);
            std::string meta = BuildMetaFrame(total);
            mg_send(client.conn, meta.c_str(), meta.size());
            if (nextAfter > client.lastOffset) {
                // Split the batch into per-1000-line SSE frames and stream
                // through the pump like the initial backlog: a 10k-line batch
                // is multi-MB, and one giant mg_send of it stalls the socket
                // (and the event loop) for the whole write.
                client.lastOffset = nextAfter;
                std::vector<std::string> frames;
                SplitLogFrames(raw, &frames);
                StreamFramesToClient(client.conn, std::move(frames), /*clearIsRespOnDone=*/false);
            } else {
                sendSseHeartbeat(client.conn);
            }
        } else {
            sendSseHeartbeat(client.conn);
        }

        if (advance) ++i;
    }
}

// =============================================================================
//  Mongoose event handler
// =============================================================================
static void fn(struct mg_connection *c, int ev, void *ev_data) {
    if (ev == MG_EV_CLOSE) {
        RemoveSseClient(c);
        g_pending_body.erase(c);
    } else if (ev == MG_EV_WRITE || ev == MG_EV_POLL) {
        // Stream any queued large response bodies (e.g. a full saved log)
        // out in small chunks as the socket drains. MG_EV_WRITE fires right
        // after each partial write, which keeps the socket in the poll write
        // set and the flow continuous (same approach mongoose uses for static
        // files in static_cb); MG_EV_POLL covers the initial fill.
        PumpPendingBody(c);
    } else if (ev == MG_EV_HTTP_MSG) {
        struct mg_http_message *hm = (struct mg_http_message *) ev_data;

        std::string uri    = MgStrToStd(hm->uri);
        std::string method = MgStrToStd(hm->method);
        std::string query  = MgStrToStd(hm->query);
        std::string remote = RemoteAddr(c);

        const bool mutatingEndpoint = uri == "/savelog" || uri == "/api/compress-saved" ||
                                      uri == "/api/bust-cache" || uri == "/clear" || uri == "/cutlog";
        const auto* requestHost = mg_http_get_header(hm, "Host");
        const auto* requestOrigin = mg_http_get_header(hm, "Origin");
        const auto* requestSite = mg_http_get_header(hm, "Sec-Fetch-Site");
        const std::string host = requestHost ? MgStrToStd(*requestHost) : "";
        const std::string origin = requestOrigin ? MgStrToStd(*requestOrigin) : "";
        const std::string site = requestSite ? MgStrToStd(*requestSite) : "";
        const bool localHost = host == "localhost:" + std::to_string(g_port) ||
                               host == "127.0.0.1:" + std::to_string(g_port);
        const bool sameOrigin = localHost && (origin.empty() || origin == "http://" + host) &&
                                (site.empty() || site == "same-origin" || site == "none");
        if (mutatingEndpoint && method != "POST") {
            mg_http_reply(c, 405, "Allow: POST\r\nCache-Control: no-store\r\n", "Method not allowed");
        } else if (mutatingEndpoint && !sameOrigin) {
            mg_http_reply(c, 403, "Cache-Control: no-store\r\n", "Forbidden");
        } else if (uri == "/api/viewer-identity" && method == "GET") {
            if (!sameOrigin) {
                mg_http_reply(c, 403, "Cache-Control: no-store\r\n", "Forbidden");
            } else {
                json identity;
#ifdef _WIN32
                HMODULE ntdll = GetModuleHandleW(L"ntdll.dll");
                const bool wine = ntdll && GetProcAddress(ntdll, "wine_get_version");
                if (!wine) {
                    identity = ViewerIdentity();
                    if (!identity.empty()) identity["dll"] = DllIdentity();
                } else {
                    identity = {{"update_check", false}};
                }
#else
                identity = {{"update_check", false}};
#endif
                mg_http_reply(c, identity.empty() ? 500 : 200,
                              "Content-Type: application/json\r\nCache-Control: no-store\r\n",
                              "%s", identity.dump().c_str());
            }
        } else if (uri == "/api/character-colors" && method == "GET") {
            const json colors = LoadCharacterColors();
            if (colors.empty()) {
                mg_http_reply(c, 503, "Cache-Control: no-store\r\n", "Character color data unavailable");
            } else {
                const int status = ServeBodyWithETag(c, hm, colors.dump(), "application/json");
                HttpLog(status, method, uri, query, remote);
            }
        } else if (uri == "/api/hub-tokens") {
            // Tokens are credentials: never expose the backup to LAN clients or
            // to a page served from an arbitrary host (including DNS rebinding).
            const bool localPeer = !c->rem.is_ip6 && c->rem.addr.ip[0] == 127;
            if (!localPeer || !sameOrigin) {
                mg_http_reply(c, 403, "Cache-Control: no-store\r\n", "Forbidden");
            } else {
                const std::string savedDir = SavedLogsDir();
                const size_t sep = savedDir.find_last_of("\\/");
                const std::string path = (sep == std::string::npos ? "" : savedDir.substr(0, sep + 1)) + ".hub-delete-tokens.json";
                json tokens = json::object();
                std::ifstream in(path, std::ios::binary);
                bool valid = true;
                if (in.is_open()) {
                    try { in >> tokens; valid = tokens.is_object(); }
                    catch (...) { valid = false; }
                    in.close();
                }
                if (!valid) {
                    mg_http_reply(c, 500, "Cache-Control: no-store\r\n", "Invalid token backup");
                } else if (method == "GET") {
                    mg_http_reply(c, 200, "Content-Type: application/json\r\nCache-Control: no-store\r\n", "%s", tokens.dump().c_str());
                } else if (method == "POST") {
                    try {
                        json request = json::parse(MgStrToStd(hm->body));
                        std::string id = request.at("id").get<std::string>();
                        if (id.empty() || id.size() > 128 || !request.contains("token")) throw std::runtime_error("invalid token");
                        if (request["token"].is_null()) {
                            tokens.erase(id);
                        } else {
                            std::string token = request["token"].get<std::string>();
                            if (token.empty() || token.size() > 256) throw std::runtime_error("invalid token");
                            tokens[id] = token;
                        }
                        const std::string temp = path + ".tmp";
                        std::ofstream out(temp, std::ios::binary | std::ios::trunc);
#ifndef _WIN32
                        chmod(temp.c_str(), S_IRUSR | S_IWUSR);
#endif
                        out << tokens.dump(2);
                        out.close();
                        if (!out) throw std::runtime_error("cannot write token backup");
#ifdef _WIN32
                        if (!MoveFileExA(temp.c_str(), path.c_str(), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH))
                            throw std::runtime_error("cannot replace token backup");
#else
                        if (std::rename(temp.c_str(), path.c_str()) != 0)
                            throw std::runtime_error("cannot replace token backup");
#endif
                        mg_http_reply(c, 200, "Content-Type: application/json\r\nCache-Control: no-store\r\n", "{\"ok\":true}");
                    } catch (...) {
                        mg_http_reply(c, 500, "Cache-Control: no-store\r\n", "Could not update token backup");
                    }
                } else {
                    mg_http_reply(c, 405, "Cache-Control: no-store\r\n", "Method not allowed");
                }
            }
        } else if (uri == "/.hub-delete-tokens.json" || uri == "/.hub-delete-tokens.json.tmp") {
            mg_http_reply(c, 404, "Cache-Control: no-store\r\n", "Not found");
        } else if (uri == "/" || g_static_files.count(uri.substr(1)) > 0) {
            std::string filename = (uri == "/") ? "index.html" : uri.substr(1);
            std::string base = g_local_mode ? std::string(".") : g_mogs_data_dir;
            std::string filepath = base + "/" + filename;
            std::ifstream file(filepath);
            if (file.good()) {
                ServerLog("Serve %s from disk (%s)", filename.c_str(), filepath.c_str());
                std::stringstream buffer;
                buffer << file.rdbuf();
                std::string body = buffer.str();
                int status = ServeBodyWithETag(c, hm, body, GetContentType(filename));
                HttpLog(status, method, uri, query, remote);
            } else if (!g_local_mode) {
                // Remote mode – fetch from GitHub and cache into mogsData.
                ServerLog("Not cached, fetching %s", filename.c_str());
                std::string url = std::string(REMOTE_BASE);
                url += (uri == "/") ? "/index.html" : uri;
                std::string body = FetchRemoteFile(url);
                if (!body.empty()) {
                    CacheToMogsData(filepath, body);
                    int status = ServeBodyWithETag(c, hm, body, GetContentType(filename));
                    HttpLog(status, method, uri, query, remote);
                } else {
                    mg_http_reply(c, 502, "Content-Type: text/plain\r\n", "Failed to fetch remote file");
                    HttpLog(502, method, uri, query, remote);
                }
            } else {
                // Local mode – read from disk
                mg_http_reply(c, 404, "Content-Type: text/plain\r\n", "File not found");
                HttpLog(404, method, uri, query, remote);
            }
        } else if (uri.find("/api/ssassets/") == 0) {
            std::string relative = uri.substr(std::string("/api/ssassets/").size());
            if (relative.empty() || relative.find("..") != std::string::npos ||
                relative.find('\\') != std::string::npos) {
                mg_http_reply(c, 400, "Content-Type: text/plain\r\n", "Invalid asset path");
                HttpLog(400, method, uri, query, remote);
            } else if (g_local_mode && g_ssassets_dir.empty()) {
                std::string location = std::string(SSASSETS_REMOTE_BASE) + relative;
                mg_http_reply(c, 302, ("Location: " + location + "\r\n").c_str(), "");
                HttpLog(302, method, uri, query, remote);
            } else {
                std::string base = g_ssassets_dir.empty()
                    ? (g_mogs_data_dir + "/ssassets") : g_ssassets_dir;
                std::string filepath = base + "/" + relative;
                std::ifstream file(filepath, std::ios::binary);
                if (file.good()) {
                    ServerLog("Serve asset from disk (%s)", filepath.c_str());
                    mg_http_serve_opts opts = {};
                    opts.extra_headers = "Cache-Control: no-cache\r\n";
                    mg_http_serve_file(c, hm, filepath.c_str(), &opts);
                    HttpLog(200, method, uri, query, remote);
                } else if (g_ssassets_dir.empty()) {
                    // Lazy fetch from GitHub, cached into mogsData/ssassets.
                    ServerLog("Asset not cached, fetching %s", relative.c_str());
                    std::string body = FetchRemoteFile(std::string(SSASSETS_REMOTE_BASE) + relative);
                    if (!body.empty()) {
                        CacheToMogsData(filepath, body);
                        mg_http_serve_opts opts = {};
                        opts.extra_headers = "Cache-Control: no-cache\r\n";
                        mg_http_serve_file(c, hm, filepath.c_str(), &opts);
                        HttpLog(200, method, uri, query, remote);
                    } else {
                        mg_http_reply(c, 502, "Content-Type: text/plain\r\n", "Failed to fetch asset");
                        HttpLog(502, method, uri, query, remote);
                    }
                } else {
                    mg_http_reply(c, 404, "Content-Type: text/plain\r\n", "Asset file not found");
                    HttpLog(404, method, uri, query, remote);
                }
            }
        } else if (uri.find("/api/stella-data/") == 0) {
            std::string relative = uri.substr(std::string("/api/stella-data/").size());
            if (relative.empty() || relative.find("..") != std::string::npos ||
                relative.find('\\') != std::string::npos) {
                mg_http_reply(c, 400, "Content-Type: text/plain\r\n", "Invalid data path");
                HttpLog(400, method, uri, query, remote);
            } else {
                std::string base = g_stella_data_dir.empty()
                    ? (g_mogs_data_dir + "/data") : g_stella_data_dir;
                std::string filepath = base + "/" + relative;
                std::ifstream file(filepath, std::ios::binary);
                if (file.good()) {
                    ServerLog("Serve %s from disk (%s)", relative.c_str(), filepath.c_str());
                    std::stringstream buffer;
                    buffer << file.rdbuf();
                    std::string body = buffer.str();
                    int status = ServeBodyWithETag(c, hm, body, GetContentType(relative));
                    HttpLog(status, method, uri, query, remote);
                } else if (g_stella_data_dir.empty()) {
                    // Fallback: fetch from GitHub and cache into mogsData/data.
                    ServerLog("Data not cached, fetching %s", relative.c_str());
                    std::string body = FetchRemoteFile(std::string(STELLA_DATA_REMOTE_BASE) + relative);
                    if (body.empty()) {
                        mg_http_reply(c, 502, "Content-Type: text/plain\r\n", "Failed to fetch data file");
                        HttpLog(502, method, uri, query, remote);
                    } else {
                        CacheToMogsData(filepath, body);
                        int status = ServeBodyWithETag(c, hm, body, GetContentType(relative));
                        HttpLog(status, method, uri, query, remote);
                    }
                } else {
                    mg_http_reply(c, 404, "Content-Type: text/plain\r\n", "Data file not found");
                    HttpLog(404, method, uri, query, remote);
                }
            }
        } else if (uri.find("/api/log") == 0) {
            size_t after = 0;
            struct mg_str q = hm->query;
            char after_buf[32] = {0};
            if (mg_http_get_var(&q, "after", after_buf, sizeof(after_buf)) > 0) {
                after = static_cast<size_t>(std::stoull(after_buf));
            }

            // If ?savedlog=<name> is present, serve that saved file instead.
            char savedlog_buf[256] = {0};
            std::string body;
            if (mg_http_get_var(&q, "savedlog", savedlog_buf, sizeof(savedlog_buf)) > 0) {
                std::string safe_name = SanitiseName(std::string(savedlog_buf));
                bool isCompact = false;
                std::string saved_path = ResolveSavedLogPath(safe_name, isCompact);
                if (!saved_path.empty() && isCompact) {
                    bool snapUpdated = false;
                    g_value_snapshots.ensureFileHasSnapshot(saved_path, snapUpdated);
                    bool readOk = false;
                    {
                        std::lock_guard<std::mutex> ioLk(g_value_snapshots.ioMutex());
                        std::ifstream gzFile(saved_path, std::ios::binary | std::ios::ate);
                        if (gzFile.is_open()) {
                            std::streamsize sz = gzFile.tellg();
                            gzFile.seekg(0, std::ios::beg);
                            body.resize(static_cast<size_t>(sz));
                            gzFile.read(&body[0], sz);
                            readOk = gzFile.good();
                        }
                    }
                    if (readOk) {
                        if (body.size() > kStreamThresholdBytes) {
                            mg_printf(c, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Encoding: gzip\r\nCache-Control: no-cache\r\nContent-Length: %lu\r\n\r\n", (unsigned long) body.size());
                            StreamBodyToClient(c, std::move(body));
                        } else {
                            mg_printf(c, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Encoding: gzip\r\nCache-Control: no-cache\r\nContent-Length: %lu\r\n\r\n", (unsigned long) body.size());
                            mg_send(c, body.data(), body.size());
                            c->is_resp = 0;
                        }
                        HttpLog(200, method, uri, query, remote);
                    } else {
                        mg_http_reply(c, 500, "Content-Type: application/json\r\nCache-Control: no-cache\r\n",
                            "{\"error\":\"could not read saved log\"}");
                        HttpLog(500, method, uri, query, remote);
                    }
                } else if (!saved_path.empty()) {
                    body = ReadRawLinesFrom(saved_path, after, kMaxEventsPerSseBatch, nullptr, nullptr);
                    if (body.size() > kStreamThresholdBytes) {
                        mg_printf(c, "HTTP/1.1 200 OK\r\nContent-Type: application/x-ndjson\r\nCache-Control: no-cache\r\nContent-Length: %lu\r\n\r\n", (unsigned long) body.size());
                        StreamBodyToClient(c, std::move(body));
                    } else {
                        mg_http_reply(c, 200, "Content-Type: application/x-ndjson\r\nCache-Control: no-cache\r\n", "%s", body.c_str());
                    }
                    HttpLog(200, method, uri, query, remote);
                } else {
                    mg_http_reply(c, 404, "Content-Type: application/json\r\nCache-Control: no-cache\r\n",
                        "{\"error\":\"saved log not found\"}");
                    HttpLog(404, method, uri, query, remote);
                }
            } else {
                body = ReadRawLines(after, kMaxEventsPerSseBatch, nullptr, nullptr);
                if (body.size() > kStreamThresholdBytes) {
                    mg_printf(c, "HTTP/1.1 200 OK\r\nContent-Type: application/x-ndjson\r\nCache-Control: no-cache\r\nContent-Length: %lu\r\n\r\n", (unsigned long) body.size());
                    StreamBodyToClient(c, std::move(body));
                } else {
                    mg_http_reply(c, 200, "Content-Type: application/x-ndjson\r\nCache-Control: no-cache\r\n", "%s", body.c_str());
                }
                HttpLog(200, method, uri, query, remote);
            }
        } else if (uri == "/api/export-compact" && method == "GET") {
            struct mg_str q = hm->query;
            char savedlog_buf[256] = {0};
            if (mg_http_get_var(&q, "savedlog", savedlog_buf, sizeof(savedlog_buf)) <= 0) {
                mg_http_reply(c, 400, "Content-Type: application/json\r\nCache-Control: no-cache\r\n",
                    "{\"error\":\"savedlog parameter required\"}");
                HttpLog(400, method, uri, query, remote);
            } else {
                std::string safe_name = SanitiseName(std::string(savedlog_buf));
                bool isCompact = false;
                std::string saved_path = ResolveSavedLogPath(safe_name, isCompact);
                if (saved_path.empty()) {
                    mg_http_reply(c, 404, "Content-Type: application/json\r\nCache-Control: no-cache\r\n",
                        "{\"error\":\"saved log not found\"}");
                    HttpLog(404, method, uri, query, remote);
                } else if (!isCompact) {
                    mg_http_reply(c, 409, "Content-Type: application/json\r\nCache-Control: no-cache\r\n",
                        "{\"error\":\"legacy_uncompressed\"}");
                    HttpLog(409, method, uri, query, remote);
                } else {
                    bool snapUpdated = false;
                    g_value_snapshots.ensureFileHasSnapshot(saved_path, snapUpdated);
                    std::string body;
                    bool readOk = false;
                    {
                        std::lock_guard<std::mutex> ioLk(g_value_snapshots.ioMutex());
                        std::ifstream gzFile(saved_path, std::ios::binary | std::ios::ate);
                        if (gzFile.is_open()) {
                            std::streamsize sz = gzFile.tellg();
                            gzFile.seekg(0, std::ios::beg);
                            body.resize(static_cast<size_t>(sz));
                            gzFile.read(&body[0], sz);
                            readOk = gzFile.good();
                        }
                    }
                    if (readOk) {
                        if (body.size() > kStreamThresholdBytes) {
                            mg_printf(c, "HTTP/1.1 200 OK\r\nContent-Type: application/gzip\r\nCache-Control: no-cache\r\nContent-Length: %lu\r\n\r\n", (unsigned long) body.size());
                            StreamBodyToClient(c, std::move(body));
                        } else {
                            mg_printf(c, "HTTP/1.1 200 OK\r\nContent-Type: application/gzip\r\nCache-Control: no-cache\r\nContent-Length: %lu\r\n\r\n", (unsigned long) body.size());
                            mg_send(c, body.data(), body.size());
                            c->is_resp = 0;
                        }
                        HttpLog(200, method, uri, query, remote);
                    } else {
                        mg_http_reply(c, 500, "Content-Type: application/json\r\nCache-Control: no-cache\r\n",
                            "{\"error\":\"could not read saved log\"}");
                        HttpLog(500, method, uri, query, remote);
                    }
                }
            }
        } else if (uri == "/savelog" && method == "POST") {
            // Expect JSON body: { "name": "<save name>" }
            std::string req_body = MgStrToStd(hm->body);
            std::string save_name;
            bool overwrite = false;
            try {
                json j = json::parse(req_body);
                save_name = SanitiseName(j.value("name", ""));
                overwrite = j.value("overwrite", false);
            } catch (...) {}

            if (save_name.empty()) {
                mg_http_reply(c, 400, "Content-Type: application/json\r\nCache-Control: no-cache\r\n",
                    "{\"error\":\"missing or invalid name\"}");
                HttpLog(400, method, uri, query, remote);
            } else if (!overwrite && (FileExistsReadable(SavedLogCompactPath(save_name)) ||
                                      FileExistsReadable(SavedLogLegacyPath(save_name)))) {
                json conflict = { {"error", "A saved log with this name already exists"}, {"name", save_name} };
                mg_http_reply(c, 409, "Content-Type: application/json\r\nCache-Control: no-cache\r\n", "%s", conflict.dump().c_str());
                HttpLog(409, method, uri, query, remote);
            } else {
                std::string errMsg;
                if (SaveCurrentLog(save_name, errMsg)) {
                    ServerLog("Saved log as: %s", SavedLogCompactPath(save_name).c_str());
                    json ok = { {"ok", true}, {"name", save_name}, {"file", SavedLogCompactPath(save_name)} };
                    mg_http_reply(c, 200, "Content-Type: application/json\r\nCache-Control: no-cache\r\n", "%s", ok.dump().c_str());
                    HttpLog(200, method, uri, query, remote);
                } else {
                    json err = { {"error", errMsg} };
                    mg_http_reply(c, 500, "Content-Type: application/json\r\nCache-Control: no-cache\r\n", "%s", err.dump().c_str());
                    HttpLog(500, method, uri, query, remote);
                }
            }
        } else if (uri == "/savedlogslist") {
            std::set<std::string> uniqueNames;
            std::set<std::string> compactNames;
            std::set<std::string> legacyNames;
            auto considerFile = [&](const std::string& fname) {
                static const std::string kGzExt = ".sslog.gz";
                if (fname.size() > kGzExt.size() &&
                    fname.compare(fname.size() - kGzExt.size(), kGzExt.size(), kGzExt) == 0) {
                    std::string base = fname.substr(0, fname.size() - kGzExt.size());
                    uniqueNames.insert(base);
                    compactNames.insert(base);
                } else if (fname.size() > 4 && fname.substr(fname.size() - 4) == ".txt") {
                    std::string base = fname.substr(0, fname.size() - 4);
                    if (base != "levelMap") {
                        uniqueNames.insert(base);
                        if (base != "cleared_log") legacyNames.insert(base);
                    }
                }
            };
#ifdef _WIN32
            std::string pattern = SavedLogsDir() + "\\*";
            WIN32_FIND_DATAA fd;
            HANDLE hFind = FindFirstFileA(pattern.c_str(), &fd);
            if (hFind != INVALID_HANDLE_VALUE) {
                do {
                    if (!(fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY))
                        considerFile(fd.cFileName);
                } while (FindNextFileA(hFind, &fd));
                FindClose(hFind);
            }
#else
            DIR* dir = opendir(SavedLogsDir().c_str());
            if (dir) {
                struct dirent* entry;
                while ((entry = readdir(dir)) != nullptr) {
                    considerFile(entry->d_name);
                }
                closedir(dir);
            }
#endif
            json names = json::array();
            for (const auto& n : uniqueNames) names.push_back(n);
            json uncompressed = json::array();
            size_t uncompressedTotal = 0;
            for (const auto& n : legacyNames) {
                if (compactNames.count(n)) continue;
                size_t sz = FileSizeBytes(SavedLogLegacyPath(n));
                uncompressedTotal += sz;
                uncompressed.push_back({{"name", n}, {"bytes", sz}});
            }
            std::string body = json{
                {"logs", names},
                {"uncompressed", uncompressed},
                {"uncompressedTotalBytes", uncompressedTotal}
            }.dump();
            mg_http_reply(c, 200, "Content-Type: application/json\r\nCache-Control: no-cache\r\n", "%s", body.c_str());
            HttpLog(200, method, uri, query, remote);
        } else if (uri == "/api/bust-cache" && method == "POST") {
            std::string req_body = MgStrToStd(hm->body);
            std::string scope = "all";
            bool resync = true;
            try {
                if (!req_body.empty()) {
                    json j = json::parse(req_body);
                    scope = j.value("scope", "all");
                    resync = j.value("resync", true);
                }
            } catch (...) {}

            if (scope != "all" && scope != "data" && scope != "assets" && scope != "app") {
                json err = { {"ok", false}, {"error", "invalid scope (expected all, data, assets, or app)"} };
                mg_http_reply(c, 400, "Content-Type: application/json\r\nCache-Control: no-store\r\n", "%s", err.dump().c_str());
                HttpLog(400, method, uri, query, remote);
            } else if (g_cache_bust_busy.exchange(true)) {
                json err = { {"ok", false}, {"error", "cache bust already in progress"} };
                mg_http_reply(c, 409, "Content-Type: application/json\r\nCache-Control: no-store\r\n", "%s", err.dump().c_str());
                HttpLog(409, method, uri, query, remote);
            } else {
                auto t0 = std::chrono::steady_clock::now();
                ServerLog("Cache bust requested (scope=%s, resync=%s)...", scope.c_str(), resync ? "true" : "false");
                bool resynced = false;
                uintmax_t removed = BustMogsDataCache(scope, resync, resynced);
                g_cache_bust_busy.store(false);
                auto ms = std::chrono::duration_cast<std::chrono::milliseconds>(
                    std::chrono::steady_clock::now() - t0).count();
                ServerLog("Cache bust complete (scope=%s, removed=%llu, resynced=%s, %lld ms).",
                          scope.c_str(), (unsigned long long)removed, resynced ? "true" : "false", (long long)ms);
                json ok = {
                    {"ok", true},
                    {"scope", scope},
                    {"removed", removed},
                    {"resynced", resynced},
                    {"ms", ms},
                };
                mg_http_reply(c, 200, "Content-Type: application/json\r\nCache-Control: no-store\r\n", "%s", ok.dump().c_str());
                HttpLog(200, method, uri, query, remote);
            }
        } else if (uri == "/api/compress-saved" && method == "POST") {
            std::string req_body = MgStrToStd(hm->body);
            std::string target_name;
            try {
                if (!req_body.empty()) {
                    json j = json::parse(req_body);
                    target_name = SanitiseName(j.value("name", ""));
                }
            } catch (...) {}

            if (!target_name.empty()) {
                size_t before = 0, after = 0;
                std::string errMsg;
                if (CompressLegacySavedLog(target_name, before, after, errMsg)) {
                    json ok = { {"ok", true}, {"name", target_name}, {"before", before}, {"after", after} };
                    mg_http_reply(c, 200, "Content-Type: application/json\r\nCache-Control: no-cache\r\n", "%s", ok.dump().c_str());
                    HttpLog(200, method, uri, query, remote);
                } else {
                    json err = { {"ok", false}, {"name", target_name}, {"error", errMsg} };
                    mg_http_reply(c, 500, "Content-Type: application/json\r\nCache-Control: no-cache\r\n", "%s", err.dump().c_str());
                    HttpLog(500, method, uri, query, remote);
                }
            } else {
                // Batch mode: compress all uncompressed .txt saved logs
                std::set<std::string> compactNames, legacyNames;
                auto considerFile = [&](const std::string& fname) {
                    static const std::string kGzExt = ".sslog.gz";
                    if (fname.size() > kGzExt.size() &&
                        fname.compare(fname.size() - kGzExt.size(), kGzExt.size(), kGzExt) == 0) {
                        compactNames.insert(fname.substr(0, fname.size() - kGzExt.size()));
                    } else if (fname.size() > 4 && fname.substr(fname.size() - 4) == ".txt") {
                        std::string base = fname.substr(0, fname.size() - 4);
                        if (base != "levelMap" && base != "cleared_log") legacyNames.insert(base);
                    }
                };
#ifdef _WIN32
                std::string pattern = SavedLogsDir() + "\\*";
                WIN32_FIND_DATAA fd;
                HANDLE hFind = FindFirstFileA(pattern.c_str(), &fd);
                if (hFind != INVALID_HANDLE_VALUE) {
                    do {
                        if (!(fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY))
                            considerFile(fd.cFileName);
                    } while (FindNextFileA(hFind, &fd));
                    FindClose(hFind);
                }
#else
                DIR* dir = opendir(SavedLogsDir().c_str());
                if (dir) {
                    struct dirent* entry;
                    while ((entry = readdir(dir)) != nullptr) considerFile(entry->d_name);
                    closedir(dir);
                }
#endif
                json results = json::array();
                size_t totalBefore = 0, totalAfter = 0;
                for (const auto& n : legacyNames) {
                    if (compactNames.count(n)) continue;
                    size_t before = 0, after = 0;
                    std::string errMsg;
                    if (CompressLegacySavedLog(n, before, after, errMsg)) {
                        totalBefore += before;
                        totalAfter += after;
                        results.push_back({{"name", n}, {"ok", true}, {"before", before}, {"after", after}});
                    } else {
                        results.push_back({{"name", n}, {"ok", false}, {"error", errMsg}});
                    }
                }
                json resp = {
                    {"ok", true},
                    {"results", results},
                    {"totalBefore", totalBefore},
                    {"totalAfter", totalAfter}
                };
                mg_http_reply(c, 200, "Content-Type: application/json\r\nCache-Control: no-cache\r\n", "%s", resp.dump().c_str());
                HttpLog(200, method, uri, query, remote);
            }
        } else if (uri == "/clear") {
            char savedlog_buf[256] = {0};
            struct mg_str q = hm->query;
            if (mg_http_get_var(&q, "savedlog", savedlog_buf, sizeof(savedlog_buf)) > 0) {
                // Move saved log to cleared_log.{sslog.gz|txt} instead of deleting.
                std::string safe_name = SanitiseName(std::string(savedlog_buf));
                bool isCompact = false;
                std::string saved_path = ResolveSavedLogPath(safe_name, isCompact);
                if (!saved_path.empty()) {
                    EnsureSavedLogsDir();
                    std::string cleared_path = SavedLogsDir() + (isCompact ? "/cleared_log.sslog.gz" : "/cleared_log.txt");
                    std::rename(saved_path.c_str(), cleared_path.c_str());
                    ServerLog("Saved log moved to %s", cleared_path.c_str());
                    mg_http_reply(c, 200, "Content-Type: application/json\r\nCache-Control: no-cache\r\n", "{\"ok\":true}");
                } else {
                    mg_http_reply(c, 404, "Content-Type: application/json\r\nCache-Control: no-cache\r\n", "{\"error\":\"file not found\"}");
                }
            } else {
                // Copy live log to cleared_log.txt (may be on a different fs), then truncate.
                EnsureSavedLogsDir();
                std::string cleared_path = SavedLogsDir() + "/cleared_log.txt";
                {
                    std::ifstream src(LOG_FILE, std::ios::binary);
                    if (src.good()) {
                        std::ofstream dst(cleared_path, std::ios::binary | std::ios::trunc);
                        dst << src.rdbuf();
                        ServerLog("Live log copied to cleared_log.txt: %s", cleared_path.c_str());
                    }
                }
                std::ofstream clear(LOG_FILE, std::ios::trunc);
                clear.close();
                InvalidateIndex();
                mg_http_reply(c, 200, "Content-Type: application/json\r\nCache-Control: no-cache\r\n", "{\"ok\":true}");
            }
            HttpLog(200, method, uri, query, remote);
        } else if (uri == "/cutlog") {
            struct mg_str q = hm->query;
            char offset_buf[32] = {0};
            size_t cutOffset = 0;
            if (mg_http_get_var(&q, "offset", offset_buf, sizeof(offset_buf)) > 0) {
                cutOffset = static_cast<size_t>(std::stoull(offset_buf));
            }

            std::lock_guard<std::mutex> lock(file_mutex);

            std::ifstream file(LOG_FILE);
            if (!file.is_open()) {
                mg_http_reply(c, 500, "Content-Type: application/json\r\nCache-Control: no-cache\r\n",
                    "{\"error\":\"cannot open log file\"}");
                HttpLog(500, method, uri, query, remote);
            } else {
                if (!g_index.valid) RebuildIndex(file);

                if (cutOffset >= g_index.offsets.size()) {
                    mg_http_reply(c, 400, "Content-Type: application/json\r\nCache-Control: no-cache\r\n",
                        "{\"error\":\"offset out of range\"}");
                    HttpLog(400, method, uri, query, remote);
                } else {
                    std::streampos byteOffset = g_index.offsets[cutOffset];
                    file.clear();
                    file.seekg(byteOffset);

                    std::stringstream buffer;
                    buffer << file.rdbuf();
                    std::string rest = buffer.str();
                    file.close();

                    std::ofstream out(LOG_FILE, std::ios::trunc);
                    out << rest;
                    out.close();

                    g_index.valid = false;
                    g_index.offsets.clear();
                    g_index.eof_offset = 0;

                    mg_http_reply(c, 200, "Content-Type: application/json\r\nCache-Control: no-cache\r\n",
                        "{\"ok\":true}");
                    HttpLog(200, method, uri, query, remote);
                }
            }
        } else if (uri == "/events") {
            struct mg_str q = hm->query;
            char after_buf[32] = {0};
            size_t after = 0;
            if (mg_http_get_var(&q, "after", after_buf, sizeof(after_buf)) > 0)
                after = static_cast<size_t>(std::stoull(after_buf));

            char savedlog_buf[256] = {0};
            std::string savedLogPath;
            if (mg_http_get_var(&q, "savedlog", savedlog_buf, sizeof(savedlog_buf)) > 0) {
                std::string safe_name = SanitiseName(std::string(savedlog_buf));
                std::string saved_path = SavedLogLegacyPath(safe_name);
                std::ifstream check(saved_path);
                if (!check.good()) {
                    mg_http_reply(c, 404, "Content-Type: application/json\r\nCache-Control: no-cache\r\n",
                        "{\"error\":\"saved log not found\"}");
                    HttpLog(404, method, uri, query, remote);
                    return;
                }
                savedLogPath = saved_path;
            }

            mg_send(c, SSE_HEADERS, sizeof(SSE_HEADERS) - 1);

            size_t total = 0, nextAfter = after;
            std::string raw = savedLogPath.empty()
                ? ReadRawLines(after, kMaxEventsPerSseBatch, &total, &nextAfter)
                : ReadRawLinesFrom(savedLogPath, after, kMaxEventsPerSseBatch, &total, &nextAfter);

            if (after < nextAfter) {
                // Send the backlog as [meta, log-batch1..N] SSE frames streamed
                // through the pump, so the client renders each batch while the
                // next is still in flight. The SSE response never completes, so
                // is_resp stays set.
                std::vector<std::string> frames;
                frames.push_back(BuildMetaFrame(total));
                SplitLogFrames(raw, &frames);
                StreamFramesToClient(c, std::move(frames), /*clearIsRespOnDone=*/false);
            } else {
                std::string meta = BuildMetaFrame(total);
                mg_send(c, meta.c_str(), meta.size());
                sendSseHeartbeat(c);
            }

            SseClient sc;
            sc.conn = c;
            sc.type = SSE_MAIN;
            sc.lastOffset = nextAfter;
            sc.savedLogPath = savedLogPath;
            g_sse_clients.push_back(sc);
            HttpLog(200, method, uri, query, remote);
        } else if (uri == "/emblems" || uri == "/emblems/") {
            std::string base = g_local_mode ? std::string(EMBLEM_DIR)
                                            : (g_mogs_data_dir + "/" + EMBLEM_DIR);
            std::string fp = base + "/gem_viewer.html";
            std::ifstream file(fp);
            if (file.good()) {
                std::stringstream buf; buf << file.rdbuf();
                int status = ServeBodyWithETag(c, hm, buf.str(), "text/html");
                HttpLog(status, method, uri, query, remote);
            } else if (!g_local_mode) {
                std::string url = std::string(REMOTE_BASE) + "/Emblem%20Tracker/gem_viewer.html";
                std::string body = FetchRemoteFile(url);
                if (!body.empty()) {
                    CacheToMogsData(fp, body);
                    int status = ServeBodyWithETag(c, hm, body, "text/html");
                    HttpLog(status, method, uri, query, remote);
                } else {
                    mg_http_reply(c, 502, "Content-Type: text/plain\r\n", "Failed to fetch remote file");
                    HttpLog(502, method, uri, query, remote);
                }
            } else {
                mg_http_reply(c, 404, "", "Not Found");
                HttpLog(404, method, uri, query, remote);
            }
        } else if (uri.size() >= 9 && uri.compare(0, 9, "/emblems/") == 0) {
            std::string rest = uri.substr(9);
            if (rest == "log") {
                if (EMBLEM_LOG_PATH.empty()) {
                    ServerLog("GET /emblems/log - EMBLEM_LOG_PATH is empty (no -emblemlog set, default not found)");
                    mg_http_reply(c, 404, "Content-Type: text/plain\r\n", "Emblem log not configured");
                    HttpLog(404, method, uri, query, remote);
                } else {
                    ServerLog("GET /emblems/log - trying to read: %s", EMBLEM_LOG_PATH.c_str());
                    std::ifstream file(EMBLEM_LOG_PATH);
                    if (file.good()) {
                        std::stringstream buf; buf << file.rdbuf();
                        mg_http_reply(c, 200, "Content-Type: text/plain; charset=utf-8\r\nCache-Control: no-cache\r\n",
                            "%s", buf.str().c_str());
                        HttpLog(200, method, uri, query, remote);
                    } else {
                        ServerLog("GET /emblems/log - file NOT FOUND at path: %s", EMBLEM_LOG_PATH.c_str());
                        mg_http_reply(c, 404, "Content-Type: text/plain\r\n", "Log file not found");
                        HttpLog(404, method, uri, query, remote);
                    }
                }
            } else if (rest == "events") {
                if (!g_emblem_tailer.isConfigured()) {
                    ServerLog("GET /emblems/events - emblem tailer not configured (no log file to watch)");
                    mg_http_reply(c, 503, "Content-Type: text/plain\r\n", "Emblem log not configured");
                    HttpLog(503, method, uri, query, remote);
                } else {
                    struct mg_str q = hm->query;
                    char after_buf[32] = {0};
                    size_t after = 0;
                    if (mg_http_get_var(&q, "after", after_buf, sizeof(after_buf)) > 0)
                        after = static_cast<size_t>(std::stoull(after_buf));

                    mg_send(c, SSE_HEADERS, sizeof(SSE_HEADERS) - 1);
                    auto r = g_emblem_tailer.tail(after);
                    if (r.nextOffset > after)
                        sendRawTextSse(c, r.text);
                    else
                        sendSseHeartbeat(c);

                    SseClient sc;
                    sc.conn = c;
                    sc.type = SSE_EMBLEM;
                    sc.lastOffset = r.nextOffset;
                    g_sse_clients.push_back(sc);
                    HttpLog(200, method, uri, query, remote);
                }
            } else {
                if (rest.find("..") != std::string::npos) {
                    mg_http_reply(c, 404, "", "Not Found");
                    HttpLog(404, method, uri, query, remote);
                } else {
                    std::string base = g_local_mode ? std::string(EMBLEM_DIR)
                                                    : (g_mogs_data_dir + "/" + EMBLEM_DIR);
                    std::string fp = base + "/" + rest;
                    std::ifstream file(fp);
                    if (file.good()) {
                        std::stringstream buf; buf << file.rdbuf();
                        int status = ServeBodyWithETag(c, hm, buf.str(), GetContentType(rest));
                        HttpLog(status, method, uri, query, remote);
                    } else if (!g_local_mode) {
                        std::string url = std::string(REMOTE_BASE) + "/Emblem%20Tracker/" + rest;
                        std::string body = FetchRemoteFile(url);
                        if (!body.empty()) {
                            CacheToMogsData(fp, body);
                            int status = ServeBodyWithETag(c, hm, body, GetContentType(rest));
                            HttpLog(status, method, uri, query, remote);
                        } else {
                            mg_http_reply(c, 502, "Content-Type: text/plain\r\n", "Failed to fetch remote file");
                            HttpLog(502, method, uri, query, remote);
                        }
                    } else {
                        mg_http_reply(c, 404, "", "Not Found");
                        HttpLog(404, method, uri, query, remote);
                    }
                }
            }
        } else if (uri == "/ascension" || uri == "/ascension/") {
            std::string base = g_local_mode ? std::string(ASCENSION_DIR)
                                            : (g_mogs_data_dir + "/" + ASCENSION_DIR);
            std::string fp = base + "/index.html";
            std::ifstream file(fp);
            if (file.good()) {
                std::stringstream buf; buf << file.rdbuf();
                int status = ServeBodyWithETag(c, hm, buf.str(), "text/html");
                HttpLog(status, method, uri, query, remote);
            } else if (!g_local_mode) {
                std::string url = std::string(REMOTE_BASE) + "/Star%20Tower%20Tracker/index.html";
                std::string body = FetchRemoteFile(url);
                if (!body.empty()) {
                    CacheToMogsData(fp, body);
                    int status = ServeBodyWithETag(c, hm, body, "text/html");
                    HttpLog(status, method, uri, query, remote);
                } else {
                    mg_http_reply(c, 502, "Content-Type: text/plain\r\n", "Failed to fetch remote file");
                    HttpLog(502, method, uri, query, remote);
                }
            } else {
                mg_http_reply(c, 404, "", "Not Found");
                HttpLog(404, method, uri, query, remote);
            }
        } else if (uri.size() >= 11 && uri.compare(0, 11, "/ascension/") == 0) {
            std::string rest = uri.substr(11);
            if (rest == "log") {
                if (ASCENSION_LOG_PATH.empty()) {
                    ServerLog("GET /ascension/log - ASCENSION_LOG_PATH is empty (no -ascensionlog set, default not found)");
                    mg_http_reply(c, 404, "Content-Type: text/plain\r\n", "Ascension log not configured");
                    HttpLog(404, method, uri, query, remote);
                } else {
                    ServerLog("GET /ascension/log - trying to read: %s", ASCENSION_LOG_PATH.c_str());
                    std::ifstream file(ASCENSION_LOG_PATH);
                    if (file.good()) {
                        // Stream the file (mg_http_serve_file) instead of one
                        // giant mg_http_reply: buffering a 20MB+ body makes
                        // mongoose shift its whole send queue per partial
                        // write (O(n^2)) - measured 19s on localhost.
                        mg_http_serve_opts opts = {};
                        opts.extra_headers = "Cache-Control: no-cache\r\n";
                        mg_http_serve_file(c, hm, ASCENSION_LOG_PATH.c_str(), &opts);
                        HttpLog(200, method, uri, query, remote);
                    } else {
                        ServerLog("GET /ascension/log - file NOT FOUND at path: %s", ASCENSION_LOG_PATH.c_str());
                        mg_http_reply(c, 404, "Content-Type: text/plain\r\n", "Log file not found");
                        HttpLog(404, method, uri, query, remote);
                    }
                }
            } else if (rest == "events") {
                if (!g_ascension_tailer.isConfigured()) {
                    ServerLog("GET /ascension/events - ascension tailer not configured (no log file to watch)");
                    mg_http_reply(c, 503, "Content-Type: text/plain\r\n", "Ascension log not configured");
                    HttpLog(503, method, uri, query, remote);
                } else {
                    struct mg_str q = hm->query;
                    char after_buf[32] = {0};
                    size_t after = 0;
                    if (mg_http_get_var(&q, "after", after_buf, sizeof(after_buf)) > 0)
                        after = static_cast<size_t>(std::stoull(after_buf));

                    mg_send(c, SSE_HEADERS, sizeof(SSE_HEADERS) - 1);
                    auto r = g_ascension_tailer.tail(after);
                    if (r.nextOffset > after)
                        sendRawTextSse(c, r.text);
                    else
                        sendSseHeartbeat(c);

                    SseClient sc;
                    sc.conn = c;
                    sc.type = SSE_ASCENSION;
                    sc.lastOffset = r.nextOffset;
                    g_sse_clients.push_back(sc);
                    HttpLog(200, method, uri, query, remote);
                }
            } else {
                if (rest.find("..") != std::string::npos) {
                    mg_http_reply(c, 404, "", "Not Found");
                    HttpLog(404, method, uri, query, remote);
                } else {
                    std::string base = g_local_mode ? std::string(ASCENSION_DIR)
                                                    : (g_mogs_data_dir + "/" + ASCENSION_DIR);
                    std::string fp = base + "/" + rest;
                    std::ifstream file(fp);
                    if (file.good()) {
                        std::stringstream buf; buf << file.rdbuf();
                        int status = ServeBodyWithETag(c, hm, buf.str(), GetContentType(rest));
                        HttpLog(status, method, uri, query, remote);
                    } else if (!g_local_mode) {
                        std::string url = std::string(REMOTE_BASE) + "/Star%20Tower%20Tracker/" + rest;
                        std::string body = FetchRemoteFile(url);
                        if (!body.empty()) {
                            CacheToMogsData(fp, body);
                            int status = ServeBodyWithETag(c, hm, body, GetContentType(rest));
                            HttpLog(status, method, uri, query, remote);
                        } else {
                            mg_http_reply(c, 502, "Content-Type: text/plain\r\n", "Failed to fetch remote file");
                            HttpLog(502, method, uri, query, remote);
                        }
                    } else {
                        mg_http_reply(c, 404, "", "Not Found");
                        HttpLog(404, method, uri, query, remote);
                    }
                }
            }
        } else if (!g_local_mode && !uri.empty() && uri[0] == '/' &&
                   uri.find("..") == std::string::npos &&
                   uri.find('\\') == std::string::npos) {
            // Any other file: serve from mogsData, falling back to a cached fetch.
            std::string filepath = g_mogs_data_dir + uri;
            std::ifstream file(filepath);
            if (file.good()) {
                ServerLog("Serve %s from disk (%s)", uri.c_str(), filepath.c_str());
                std::stringstream buffer;
                buffer << file.rdbuf();
                std::string body = buffer.str();
                int status = ServeBodyWithETag(c, hm, body, GetContentType(uri));
                HttpLog(status, method, uri, query, remote);
            } else {
                ServerLog("Not cached, fetching %s", uri.c_str());
                std::string url = std::string(REMOTE_BASE) + uri;
                std::string body = FetchRemoteFile(url);
                if (!body.empty()) {
                    CacheToMogsData(filepath, body);
                    int status = ServeBodyWithETag(c, hm, body, GetContentType(uri));
                    HttpLog(status, method, uri, query, remote);
                } else {
                    mg_http_reply(c, 404, "", "Not Found");
                    HttpLog(404, method, uri, query, remote);
                }
            }
        } else {
            mg_http_reply(c, 404, "", "Not Found");
            HttpLog(404, method, uri, query, remote);
        }
    }
}

// =============================================================================
//  Main
// =============================================================================
int main(int argc, char** argv) {
    // Scan all arguments: last arg that doesn't start with '-' is the log path;
    // '-local' anywhere enables local file serving mode.
    // '-emblemlog <path>' and '-ascensionlog <path>' configure tracker logs;
    // '-data <path>' opts into a local StellaSoraData directory;
    // '-assets <path>' opts into a local ssassets repository.
    for (int i = 1; i < argc; ++i) {
        std::string arg = argv[i];
        if (arg == "-local")
            g_local_mode = true;
        else if (arg == "-emblemlog" && i + 1 < argc)
            EMBLEM_LOG_PATH = argv[++i];
        else if (arg == "-ascensionlog" && i + 1 < argc)
            ASCENSION_LOG_PATH = argv[++i];
        else if (arg == "-data" && i + 1 < argc)
            g_stella_data_dir = argv[++i];
        else if (arg == "-assets" && i + 1 < argc)
            g_ssassets_dir = argv[++i];
        else if (arg == "-port" && i + 1 < argc)
            g_port = std::max(1, atoi(argv[++i]));
        else
            LOG_FILE = argv[i];
    }

    // If a directory was passed, use it for saved logs and read live log from the default path.
    if (!LOG_FILE.empty()) {
        struct stat st;
        if (stat(LOG_FILE.c_str(), &st) == 0 && S_ISDIR(st.st_mode)) {
            g_saved_logs_dir = LOG_FILE + "/saved logs";
            LOG_FILE = GetDefaultLogPath();
        }
    }

    if (LOG_FILE.empty())
        LOG_FILE = GetDefaultLogPath();

    // Default emblems/ascension logs to the same folder as the saved logs folder
    // (i.e. the directory containing LOG_FILE, or the user-passed directory if one was given).
    {
        std::string base_dir;
        if (!g_saved_logs_dir.empty()) {
            // User passed a directory - derive base_dir from it (strip "/saved logs" suffix)
            const std::string suffix = "/saved logs";
            if (g_saved_logs_dir.size() > suffix.size() &&
                g_saved_logs_dir.compare(g_saved_logs_dir.size() - suffix.size(),
                    suffix.size(), suffix) == 0) {
                base_dir = g_saved_logs_dir.substr(0,
                    g_saved_logs_dir.size() - suffix.size()) + "/";
            }
        }
        if (base_dir.empty()) {
            size_t sep = LOG_FILE.find_last_of("\\/");
            base_dir = (sep != std::string::npos) ? LOG_FILE.substr(0, sep + 1) : "";
        }
        ServerLog("LOG_FILE: %s  =>  base_dir for emblem/ascension defaults: \"%s\"",
            LOG_FILE.c_str(), base_dir.c_str());
        if (EMBLEM_LOG_PATH.empty()) {
            EMBLEM_LOG_PATH = base_dir + "http_log.txt";
            ServerLog("EMBLEM_LOG_PATH defaulted to: %s", EMBLEM_LOG_PATH.c_str());
        }
        if (ASCENSION_LOG_PATH.empty()) {
            ASCENSION_LOG_PATH = base_dir + "star_tower_log.txt";
            ServerLog("ASCENSION_LOG_PATH defaulted to: %s", ASCENSION_LOG_PATH.c_str());
        }
    }

    g_mogs_data_dir = GetExeDir() + "mogsData";
    if (!g_local_mode) {
        ServerLog("Fetching files from github into mogsData (run with \"-local\" to serve the web app from disk).");
        SyncMogsData(true);
        ScanStaticFolder(g_mogs_data_dir);
    } else {
        ServerLog("Mode: local (serving the web app from disk, data tables still synced into mogsData).");
        SyncMogsData(false);
        ScanStaticFolder(".");
    }
    if (!g_stella_data_dir.empty())
        ServerLog("StellaSoraData: local (%s)", g_stella_data_dir.c_str());
    else
        ServerLog("StellaSoraData: %s (use -data <path> for a local folder)",
                  g_mogs_data_dir.empty() ? "remote" : (g_mogs_data_dir + "/data").c_str());
    if (!g_ssassets_dir.empty())
        ServerLog("ssassets: local (%s)", g_ssassets_dir.c_str());
    else if (!g_local_mode)
        ServerLog("ssassets: lazily cached in %s/ssassets (use -assets <path> for a local folder)",
                  g_mogs_data_dir.c_str());
    else
        ServerLog("ssassets: remote (use -assets <path> for a local folder)");

    {
        std::ifstream ef(EMBLEM_LOG_PATH);
        if (ef.good()) {
            g_emblem_tailer.setPath(EMBLEM_LOG_PATH);
            ServerLog("Emblem log: %s", EMBLEM_LOG_PATH.c_str());
        } else {
            ServerLog("Emblem log NOT FOUND: %s", EMBLEM_LOG_PATH.c_str());
        }
    }
    {
        std::ifstream af(ASCENSION_LOG_PATH);
        if (af.good()) {
            g_ascension_tailer.setPath(ASCENSION_LOG_PATH);
            ServerLog("Ascension log: %s", ASCENSION_LOG_PATH.c_str());
        } else {
            ServerLog("Ascension log NOT FOUND: %s", ASCENSION_LOG_PATH.c_str());
        }
    }
    // Check if file or folder exists
#ifdef _WIN32
    std::string folderPath = LOG_FILE;
    size_t lastSlash = folderPath.find_last_of("\\/");
    if (lastSlash != std::string::npos) {
        folderPath = folderPath.substr(0, lastSlash);
        DWORD attr = GetFileAttributesA(folderPath.c_str());
        if (attr == INVALID_FILE_ATTRIBUTES || !(attr & FILE_ATTRIBUTE_DIRECTORY)) {
            ServerLog("WARNING: Folder does not exist: %s", folderPath.c_str());
            ServerLog("It gets created after you open the game once.");
            ServerLog("If it still doesn't find it, run: log_viewer.exe \"path/to/ss_jsonlog.txt\"");
        }
    }
    DWORD fileAttr = GetFileAttributesA(LOG_FILE.c_str());
    if (fileAttr == INVALID_FILE_ATTRIBUTES) {
        ServerLog("WARNING: File does not exist: %s", LOG_FILE.c_str());
    }
#else
    {
        std::string folderPath = "/dev/shm/StellaSoraLogger";
        struct stat st;
        if (stat(folderPath.c_str(), &st) != 0) {
            mkdir(folderPath.c_str(), 0755);
            ServerLog("Created log directory: %s", folderPath.c_str());
        }
    }
    std::ifstream testFile(LOG_FILE);
    if (!testFile.good()) {
        ServerLog("WARNING: File does not exist: %s", LOG_FILE.c_str());
    }
#endif

    ServerLog("Reading log from: %s", LOG_FILE.c_str());
    ServerLog("Mode: %s", g_local_mode ? "local (serving files from disk)"
                                       : "remote (serving files from mogsData cache)");
    mg_log_set(MG_LL_NONE);

    struct mg_mgr mgr;
    mg_mgr_init(&mgr);

    std::string listen_url = "http://127.0.0.1:" + std::to_string(g_port);
    mg_http_listen(&mgr, listen_url.c_str(), fn, NULL);

    mg_timer_add(&mgr, 500, MG_TIMER_REPEAT, sse_timer_cb, &mgr);

    ServerLog("Listening on http://localhost:%d", g_port);
    ServerLog("Press Ctrl+C to stop.");

    // Check existing saved logs in the background and backfill value snapshots
    // for any older .sslog.gz files that don't have one yet.
    InitValueSnapshots();
    std::thread([]() { g_value_snapshots.backfillDir(SavedLogsDir()); }).detach();

#ifndef _WIN32
    system(("xdg-open http://localhost:" + std::to_string(g_port) + " &").c_str());
    printf("\n\033[2m%-10s %-6s  %-24s  %s\033[0m\n", "time", "code", "path", "remote");
    printf("\033[2m%.10s %.6s  %.24s  %.16s\033[0m\n",
           "----------","------","------------------------","----------------");
#else
    ShellExecuteA(NULL, "open", ("http://localhost:" + std::to_string(g_port)).c_str(), NULL, NULL, SW_SHOWNORMAL);
    printf("\n%-10s %-6s  %-24s  %s\n", "time", "code", "path", "remote");
#endif

    for (;;) mg_mgr_poll(&mgr, 1000);

    mg_mgr_free(&mgr);
    return 0;
}
