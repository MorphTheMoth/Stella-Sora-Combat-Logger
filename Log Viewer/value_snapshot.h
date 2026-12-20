#pragma once

#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <cstdint>
#include <filesystem>
#include <fstream>
#include <functional>
#include <mutex>
#include <optional>
#include <string>
#include <unordered_map>
#include <vector>

#ifdef _WIN32
    #include <windows.h>
#endif

#include "../Logger Dll/include/json.hpp"
#include "gzip_util.h"

// =============================================================================
//  Per-log value snapshot builder & backfiller (v2)
//  Freezes EffectValue, OnceAdditionalAttributeValue, CharGemAttrValue,
//  HitDamage, and Effect/OnceAdditionalAttribute level-scaling metadata used by
//  a saved .sslog.gz so future game patches don't alter historical results.
// =============================================================================
class ValueSnapshotStore {
public:
    using json = nlohmann::json;
    static constexpr int kVersion = 2;

    using LoadJsonFn = std::function<bool(const std::string& relative, json& out)>;
    using LogFn      = std::function<void(const std::string& msg)>;

    void configure(LoadJsonFn loadJson, LogFn log) {
        m_loadJson = std::move(loadJson);
        m_log = std::move(log);
    }

    std::mutex& ioMutex() { return m_ioMutex; }

    void invalidate() {
        std::lock_guard<std::mutex> lk(m_tablesMutex);
        m_loaded = false;
        m_evMap.clear();
        m_oavMap.clear();
        m_gemMap.clear();
        m_hitMap.clear();
        m_lmMap.clear();
    }

    static bool writeFileAtomic(const std::string& dstPath, const std::string& bytes, std::string& errMsg) {
        std::string tmpPath = dstPath + ".tmp";
        {
            std::ofstream dst(tmpPath, std::ios::binary | std::ios::trunc);
            if (!dst.is_open()) { errMsg = "could not write " + tmpPath; return false; }
            dst.write(bytes.data(), static_cast<std::streamsize>(bytes.size()));
            dst.flush();
            if (!dst.good()) {
                std::remove(tmpPath.c_str());
                errMsg = "failed writing " + tmpPath;
                return false;
            }
        }
#ifdef _WIN32
        if (!MoveFileExA(tmpPath.c_str(), dstPath.c_str(), MOVEFILE_REPLACE_EXISTING)) {
            std::remove(tmpPath.c_str());
            errMsg = "could not replace " + dstPath;
            return false;
        }
#else
        if (std::rename(tmpPath.c_str(), dstPath.c_str()) != 0) {
            std::remove(tmpPath.c_str());
            errMsg = "could not replace " + dstPath;
            return false;
        }
#endif
        return true;
    }

    bool buildForDoc(const json& doc, json& outSnap) {
        if (!ensureTablesLoaded()) return false;

        json snapEv = json::object();
        json snapOav = json::object();
        json snapGem = json::object();
        json snapHit = json::object();
        json snapLm = json::object();

        std::lock_guard<std::mutex> lk(m_tablesMutex);

        auto addOne = [](const std::unordered_map<int64_t, json>& src, json& dst, int64_t id) {
            if (id <= 0) return;
            auto it = src.find(id);
            if (it == src.end()) return;
            std::string key = std::to_string(id);
            if (!dst.contains(key)) dst[key] = it->second;
        };

        auto addWithSiblings = [&](const std::unordered_map<int64_t, json>& src, json& dst,
                                   int64_t configId, int64_t valueConfigId) {
            addOne(src, dst, valueConfigId);
            addOne(src, dst, configId);
            if (configId <= 0) return;
            for (int lvl = 0; lvl <= 60; ++lvl)
                addOne(src, dst, configId + static_cast<int64_t>(lvl) * 10);
            if (valueConfigId > 0 && configId >= 1000) {
                int64_t lo = configId - (configId % 1000);
                if (valueConfigId > lo && valueConfigId - lo < 1000) {
                    int64_t rel = valueConfigId - lo;
                    int64_t P = rel / 100, V = rel % 10;
                    for (int lvl = 0; lvl <= 15; ++lvl)
                        addOne(src, dst, lo + P * 100 + static_cast<int64_t>(lvl) * 10 + V);
                }
            }
        };

        if (auto itPools = doc.find("pools"); itPools != doc.end() && itPools->is_object()) {
            if (auto itEf = itPools->find("ef"); itEf != itPools->end() && itEf->is_array()) {
                for (const auto& e : *itEf) {
                    if (!e.is_object()) continue;
                    int64_t cid = optInt(e, "configId").value_or(0);
                    int64_t vcid = optInt(e, "valueConfigId").value_or(0);
                    addWithSiblings(m_evMap, snapEv, cid, vcid);
                    addOne(m_lmMap, snapLm, cid);
                }
            }
            if (auto itAd = itPools->find("ad"); itAd != itPools->end() && itAd->is_array()) {
                for (const auto& e : *itAd) {
                    if (!e.is_object()) continue;
                    int64_t cid = optInt(e, "attrId").value_or(optInt(e, "configId").value_or(0));
                    int64_t vcid = optInt(e, "valueConfigId").value_or(0);
                    addWithSiblings(m_oavMap, snapOav, cid, vcid);
                    addOne(m_lmMap, snapLm, cid);
                }
            }
            if (auto itHc = itPools->find("hc"); itHc != itPools->end() && itHc->is_array()) {
                for (const auto& hc : *itHc) {
                    if (!hc.is_object()) continue;
                    addOne(m_hitMap, snapHit, optInt(hc, "hitDamageId").value_or(0));
                }
            }
        }

        if (auto itEvents = doc.find("events"); itEvents != doc.end() && itEvents->is_array()) {
            for (const auto& ev : *itEvents) {
                if (!ev.is_object()) continue;
                std::string ty = ev.value("Type", "");
                if (ty != "Record" && ty != "Origin") continue;
                const json* rec = &ev;
                if (auto itR = ev.find("Record"); itR != ev.end() && itR->is_object()) rec = &(*itR);
                auto itChars = rec->find("chars");
                if (itChars == rec->end() || !itChars->is_array()) continue;
                for (const auto& ch : *itChars) {
                    if (!ch.is_object()) continue;
                    auto itGems = ch.find("gems");
                    if (itGems == ch.end() || !itGems->is_array()) continue;
                    for (const auto& g : *itGems) {
                        if (!g.is_object()) continue;
                        if (auto itAttrs = g.find("attrs"); itAttrs != g.end() && itAttrs->is_array()) {
                            for (const auto& roll : *itAttrs) {
                                if (roll.is_array() && !roll.empty() && roll[0].is_number_integer())
                                    addOne(m_gemMap, snapGem, roll[0].get<int64_t>());
                            }
                        }
                        if (auto itEffs = g.find("effects"); itEffs != g.end() && itEffs->is_array()) {
                            for (const auto& eid : *itEffs) {
                                if (eid.is_number_integer()) {
                                    addOne(m_evMap, snapEv, eid.get<int64_t>());
                                    addOne(m_lmMap, snapLm, eid.get<int64_t>());
                                }
                            }
                        }
                    }
                }
            }
        }

        outSnap = json::object();
        outSnap["v"] = kVersion;
        if (!snapEv.empty())  outSnap["ev"]  = std::move(snapEv);
        if (!snapOav.empty()) outSnap["oav"] = std::move(snapOav);
        if (!snapGem.empty()) outSnap["gem"] = std::move(snapGem);
        if (!snapHit.empty()) outSnap["hit"] = std::move(snapHit);
        if (!snapLm.empty())  outSnap["lm"]  = std::move(snapLm);
        return true;
    }

    bool ensureFileHasSnapshot(const std::string& gzPath, bool& outUpdated,
                               const std::string& progressTag = "") {
        outUpdated = false;
        std::lock_guard<std::mutex> ioLk(m_ioMutex);

        std::string gzBytes;
        {
            std::ifstream f(gzPath, std::ios::binary | std::ios::ate);
            if (!f.is_open()) return false;
            std::streamsize sz = f.tellg();
            if (sz <= 0) return false;
            f.seekg(0, std::ios::beg);
            gzBytes.resize(static_cast<size_t>(sz));
            f.read(&gzBytes[0], sz);
            if (!f.good()) return false;
        }

        std::string rawJson;
        if (!gzip_util::Decompress(gzBytes, rawJson)) return false;

        size_t snapPos = rawJson.find("\"valueSnapshot\"");
        if (snapPos != std::string::npos) {
            std::string verNeedle = "\"v\":" + std::to_string(kVersion);
            if (rawJson.find(verNeedle, snapPos) != std::string::npos) return true;
        }

        json doc;
        try { doc = json::parse(rawJson); } catch (...) { return false; }
        if (!doc.is_object() || doc.value("format", "") != "sslog-v1") return false;
        if (auto itSnap = doc.find("valueSnapshot");
            itSnap != doc.end() && itSnap->is_object() &&
            itSnap->value("v", 0) >= kVersion) {
            return true;
        }

        std::string name = std::filesystem::path(gzPath).filename().string();
        std::string action = doc.contains("valueSnapshot") ? "upgrading" : "adding";
        log("Value snapshots: " + (progressTag.empty() ? "" : progressTag + " ")
            + action + " snapshot in '" + name + "'...");

        json snap;
        if (!buildForDoc(doc, snap)) return false;
        doc["valueSnapshot"] = std::move(snap);

        std::string newGz = gzip_util::Compress(doc.dump());
        std::string errMsg;
        if (!writeFileAtomic(gzPath, newGz, errMsg)) {
            log("Value snapshot write failed for '" + name + "': " + errMsg);
            return false;
        }
        outUpdated = true;
        return true;
    }

    void backfillDir(const std::string& savedLogsDir) {
        auto t0 = std::chrono::steady_clock::now();
        std::vector<std::string> files;
        static const std::string kGzExt = ".sslog.gz";
        std::error_code ec;

        if (std::filesystem::exists(savedLogsDir, ec)) {
            for (const auto& entry : std::filesystem::directory_iterator(savedLogsDir, ec)) {
                if (!entry.is_regular_file(ec)) continue;
                std::string fname = entry.path().filename().string();
                if (fname.size() > kGzExt.size() &&
                    fname.compare(fname.size() - kGzExt.size(), kGzExt.size(), kGzExt) == 0 &&
                    fname != "cleared_log.sslog.gz") {
                    files.push_back(entry.path().string());
                }
            }
        }
        if (files.empty()) return;

        log("Value snapshots: checking " + std::to_string(files.size()) + " saved logs...");

        size_t updated = 0, failed = 0;
        for (size_t i = 0; i < files.size(); ++i) {
            bool didUpdate = false;
            std::string tag = "[" + std::to_string(i + 1) + "/" + std::to_string(files.size()) + "]";
            if (!ensureFileHasSnapshot(files[i], didUpdate, tag)) {
                log("Value snapshots: " + tag + " failed '" + std::filesystem::path(files[i]).filename().string() + "'");
                ++failed;
            } else if (didUpdate) {
                ++updated;
            }
        }

        auto ms = std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::steady_clock::now() - t0).count();
        if (updated > 0 || failed > 0) {
            log("Value snapshots: backfilled " + std::to_string(updated) + "/" + std::to_string(files.size())
                + " saved logs (" + std::to_string(failed) + " failed) in " + std::to_string(ms) + " ms.");
        } else {
            log("Value snapshots: all " + std::to_string(files.size())
                + " saved logs already up to date (" + std::to_string(ms) + " ms).");
        }
    }

private:
    static bool effectTypeHasAttr(int et) {
        switch (et) {
            case 12: case 34: case 36: case 37: case 45: case 46:
            case 52: case 53: case 54: case 55: case 56: case 57:
            case 58: case 59: case 60: case 61: case 62: case 63:
                return true;
            default:
                return false;
        }
    }

    static int64_t parseKeyId(const std::string& k) {
        char* end = nullptr;
        long long id = std::strtoll(k.c_str(), &end, 10);
        return (end && end != k.c_str()) ? static_cast<int64_t>(id) : 0;
    }

    static std::optional<int64_t> optInt(const json& obj, const char* key) {
        auto it = obj.find(key);
        if (it == obj.end() || it->is_null()) return std::nullopt;
        if (it->is_number_integer()) return it->get<int64_t>();
        if (it->is_number_float()) return static_cast<int64_t>(it->get<double>());
        if (it->is_string()) {
            const std::string& s = it->get_ref<const std::string&>();
            if (s.empty()) return std::nullopt;
            char* end = nullptr;
            long long v = std::strtoll(s.c_str(), &end, 10);
            if (end && end != s.c_str()) return static_cast<int64_t>(v);
        }
        return std::nullopt;
    }

    static std::optional<double> optDouble(const json& obj, const char* key) {
        auto it = obj.find(key);
        if (it == obj.end() || it->is_null()) return std::nullopt;
        if (it->is_number()) return it->get<double>();
        if (it->is_string()) {
            const std::string& s = it->get_ref<const std::string&>();
            if (s.empty()) return std::nullopt;
            char* end = nullptr;
            double v = std::strtod(s.c_str(), &end);
            if (end && end != s.c_str()) return v;
        }
        return std::nullopt;
    }

    void log(const std::string& msg) const {
        if (m_log) m_log(msg);
    }

    bool ensureTablesLoaded() {
        std::lock_guard<std::mutex> lk(m_tablesMutex);
        if (m_loaded) return true;
        if (!m_loadJson) return false;

        log("Value snapshots: loading datamine tables...");
        json jEv, jOav, jGem, jHit, jEff, jOa;
        if (!m_loadJson("EN/bin/EffectValue.json", jEv)) return false;
        m_loadJson("EN/bin/OnceAdditionalAttributeValue.json", jOav);
        m_loadJson("EN/bin/CharGemAttrValue.json", jGem);
        m_loadJson("EN/bin/HitDamage.json", jHit);
        m_loadJson("EN/bin/Effect.json", jEff);
        m_loadJson("EN/bin/OnceAdditionalAttribute.json", jOa);

        m_evMap.clear(); m_oavMap.clear(); m_gemMap.clear(); m_hitMap.clear(); m_lmMap.clear();

        for (auto& [k, ev] : jEv.items()) {
            int64_t id = ev.is_object() ? parseKeyId(k) : 0;
            if (!id) continue;
            auto et = optInt(ev, "EffectType");
            json row = json::array({ et ? json(*et) : json(nullptr) });
            if (et && effectTypeHasAttr(static_cast<int>(*et))) {
                auto at = optInt(ev, "EffectTypeFirstSubtype");
                auto st = optInt(ev, "EffectTypeSecondSubtype");
                auto val = optDouble(ev, "EffectTypeParam1");
                auto step = optDouble(ev, "EffectTypeParam4");
                auto thresh = optDouble(ev, "EffectTypeParam5");
                auto cap = optDouble(ev, "EffectTypeParam6");
                row.push_back(at ? json(*at) : json(nullptr));
                row.push_back(st ? json(*st) : json(nullptr));
                row.push_back(val ? json(*val) : json(nullptr));
                if (step || thresh || cap) {
                    row.push_back(step ? json(*step) : json(nullptr));
                    row.push_back(thresh ? json(*thresh) : json(nullptr));
                    row.push_back(cap ? json(*cap) : json(nullptr));
                }
            }
            m_evMap.emplace(id, std::move(row));
        }

        if (jOav.is_object()) {
            for (auto& [k, oa] : jOav.items()) {
                int64_t id = oa.is_object() ? parseKeyId(k) : 0;
                if (!id) continue;
                json slots = json::array();
                for (int n = 1; n <= 3; ++n) {
                    auto at = optInt(oa, ("AttributeType" + std::to_string(n)).c_str());
                    auto pt = optInt(oa, ("ParameterType" + std::to_string(n)).c_str());
                    auto rv = optDouble(oa, ("Value" + std::to_string(n)).c_str());
                    if ((!at || *at == 0) && (!pt || *pt == 0)) continue;
                    slots.push_back(json::array({
                        n,
                        at ? json(*at) : json(nullptr),
                        pt ? json(*pt) : json(nullptr),
                        rv ? json(*rv / 10000.0) : json(nullptr),
                    }));
                }
                if (!slots.empty()) m_oavMap.emplace(id, std::move(slots));
            }
        }

        if (jGem.is_object()) {
            for (auto& [k, v] : jGem.items()) {
                int64_t id = v.is_object() ? parseKeyId(k) : 0;
                auto at = id ? optInt(v, "AttrType") : std::nullopt;
                if (!at) continue;
                auto first = optInt(v, "AttrTypeFirstSubtype");
                auto second = optInt(v, "AttrTypeSecondSubtype");
                auto val = optDouble(v, "Value");
                m_gemMap.emplace(id, json::array({
                    *at,
                    first ? json(*first) : json(nullptr),
                    second ? json(*second) : json(nullptr),
                    val ? json(*val) : json(nullptr),
                }));
            }
        }

        if (jHit.is_object()) {
            for (auto& [k, v] : jHit.items()) {
                int64_t id = (v.is_object() && v.contains("levelTypeData")) ? parseKeyId(k) : 0;
                if (!id) continue;
                json sp = json::array();
                if (auto itSp = v.find("SkillPercentAmend"); itSp != v.end() && itSp->is_array()) {
                    for (const auto& x : *itSp) {
                        if (x.is_number_integer()) sp.push_back(x.get<int64_t>());
                        else if (x.is_number_float()) sp.push_back(static_cast<int64_t>(x.get<double>()));
                        else if (x.is_string()) sp.push_back(parseKeyId(x.get_ref<const std::string&>()));
                        else sp.push_back(0);
                    }
                }
                m_hitMap.emplace(id, json::array({
                    optInt(v, "DamageBonusType").value_or(0),
                    std::move(sp),
                    optInt(v, "levelTypeData").value_or(0),
                    optInt(v, "LevelData").value_or(0),
                }));
            }
        }

        if (jEff.is_object()) {
            for (auto& [k, v] : jEff.items()) {
                int64_t id = (v.is_object() && v.contains("levelTypeData")) ? parseKeyId(k) : 0;
                if (!id) continue;
                json row = json::array({
                    optInt(v, "levelTypeData").value_or(0),
                    optInt(v, "LevelData").value_or(0),
                });
                if (auto itMs = v.find("MainOrSupport"); itMs != v.end() && !itMs->is_null()) {
                    if (itMs->is_number_integer() && itMs->get<int64_t>() != 0) row.push_back(*itMs);
                    else if (itMs->is_string() && !itMs->get_ref<const std::string&>().empty()) row.push_back(*itMs);
                }
                m_lmMap[id] = std::move(row);
            }
        }

        if (jOa.is_object()) {
            for (auto& [k, v] : jOa.items()) {
                int64_t id = (v.is_object() && v.contains("levelTypeData") && !v["levelTypeData"].is_null())
                    ? parseKeyId(k) : 0;
                if (!id) continue;
                m_lmMap[id] = json::array({
                    optInt(v, "levelTypeData").value_or(0),
                    optInt(v, "LevelData").value_or(0),
                });
            }
        }

        m_loaded = !m_evMap.empty();
        return m_loaded;
    }

    LoadJsonFn m_loadJson;
    LogFn m_log;
    std::mutex m_ioMutex;
    std::mutex m_tablesMutex;
    bool m_loaded = false;
    std::unordered_map<int64_t, json> m_evMap;
    std::unordered_map<int64_t, json> m_oavMap;
    std::unordered_map<int64_t, json> m_gemMap;
    std::unordered_map<int64_t, json> m_hitMap;
    std::unordered_map<int64_t, json> m_lmMap;
};
