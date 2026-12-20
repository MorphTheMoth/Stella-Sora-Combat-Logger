#pragma once

#include <algorithm>
#include <array>
#include <cstdint>
#include <string>
#include <vector>

// =============================================================================
//  Self-contained RFC 1951 + RFC 1952 gzip compressor & decompressor
//  Zero external library dependencies - works identically on Linux & Windows.
// =============================================================================
namespace gzip_util {

inline constexpr int kLenBase[29] = {
    3,4,5,6,7,8,9,10, 11,13,15,17, 19,23,27,31,
    35,43,51,59, 67,83,99,115, 131,163,195,227, 258
};
inline constexpr int kLenExtra[29] = {
    0,0,0,0,0,0,0,0, 1,1,1,1, 2,2,2,2,
    3,3,3,3, 4,4,4,4, 5,5,5,5, 0
};
inline constexpr int kDistBase[30] = {
    1,2,3,4, 5,7, 9,13, 17,25, 33,49, 65,97, 129,193,
    257,385, 513,769, 1025,1537, 2049,3073, 4097,6145,
    8193,12289, 16385,24577
};
inline constexpr int kDistExtra[30] = {
    0,0,0,0, 1,1, 2,2, 3,3, 4,4, 5,5, 6,6,
    7,7, 8,8, 9,9, 10,10, 11,11, 12,12, 13,13
};

inline uint32_t Crc32(const uint8_t* data, size_t len) {
    static uint32_t table[256];
    static bool init = false;
    if (!init) {
        for (uint32_t i = 0; i < 256; ++i) {
            uint32_t c = i;
            for (int k = 0; k < 8; ++k)
                c = (c & 1) ? (0xEDB88320u ^ (c >> 1)) : (c >> 1);
            table[i] = c;
        }
        init = true;
    }
    uint32_t crc = 0xFFFFFFFFu;
    for (size_t i = 0; i < len; ++i)
        crc = table[(crc ^ data[i]) & 0xFFu] ^ (crc >> 8);
    return crc ^ 0xFFFFFFFFu;
}

struct BitWriter {
    std::string out;
    uint32_t buf = 0;
    int bits = 0;

    void putBits(uint32_t val, int n) {
        buf |= (val << bits);
        bits += n;
        while (bits >= 8) {
            out.push_back(static_cast<char>(buf & 0xFFu));
            buf >>= 8;
            bits -= 8;
        }
    }

    // Write n bits MSB-first (used for RFC 1951 Huffman codes)
    void putBitsRev(uint32_t val, int n) {
        uint32_t rev = 0;
        for (int i = 0; i < n; ++i) {
            rev = (rev << 1) | (val & 1u);
            val >>= 1;
        }
        putBits(rev, n);
    }

    void emitFixedLitLen(int sym) {
        if (sym <= 143)      putBitsRev(static_cast<uint32_t>(sym + 48), 8);
        else if (sym <= 255) putBitsRev(static_cast<uint32_t>(sym - 144 + 400), 9);
        else if (sym <= 279) putBitsRev(static_cast<uint32_t>(sym - 256), 7);
        else                 putBitsRev(static_cast<uint32_t>(sym - 280 + 192), 8);
    }

    void flushByte() {
        if (bits > 0) {
            out.push_back(static_cast<char>(buf & 0xFFu));
            buf = 0;
            bits = 0;
        }
    }
};

struct InflateBitReader {
    const uint8_t* data;
    size_t size;
    size_t pos = 0;
    uint32_t buf = 0;
    int bits = 0;

    bool readBits(int n, uint32_t& out) {
        while (bits < n) {
            if (pos >= size) return false;
            buf |= static_cast<uint32_t>(data[pos++]) << bits;
            bits += 8;
        }
        out = buf & ((n == 32) ? 0xFFFFFFFFu : ((1u << n) - 1u));
        buf >>= n;
        bits -= n;
        return true;
    }

    void alignByte() {
        int drop = bits & 7;
        buf >>= drop;
        bits -= drop;
    }

    bool readByteAligned(uint8_t& out) {
        if (bits >= 8) {
            out = static_cast<uint8_t>(buf & 0xFFu);
            buf >>= 8;
            bits -= 8;
            return true;
        }
        if (pos >= size) return false;
        out = data[pos++];
        return true;
    }
};

struct InflateHuffman {
    static constexpr int kMaxBits = 15;
    std::array<int, kMaxBits + 1> count{};
    std::vector<int> symbols;

    bool build(const int* lengths, int numSymbols) {
        count.fill(0);
        for (int i = 0; i < numSymbols; ++i) {
            if (lengths[i] < 0 || lengths[i] > kMaxBits) return false;
            count[lengths[i]]++;
        }
        if (count[0] == numSymbols) {
            symbols.clear();
            return true;
        }
        int left = 1;
        for (int len = 1; len <= kMaxBits; ++len) {
            left <<= 1;
            left -= count[len];
            if (left < 0) return false;
        }
        std::array<int, kMaxBits + 1> offs{};
        offs[1] = 0;
        for (int len = 1; len < kMaxBits; ++len)
            offs[len + 1] = offs[len] + count[len];
        symbols.assign(offs[kMaxBits] + count[kMaxBits], 0);
        for (int sym = 0; sym < numSymbols; ++sym) {
            int len = lengths[sym];
            if (len > 0) symbols[offs[len]++] = sym;
        }
        return true;
    }

    bool decode(InflateBitReader& br, int& outSym) const {
        int code = 0, first = 0, index = 0;
        for (int len = 1; len <= kMaxBits; ++len) {
            uint32_t bit = 0;
            if (!br.readBits(1, bit)) return false;
            code |= static_cast<int>(bit);
            int c = count[len];
            if (code - c < first) {
                outSym = symbols[index + (code - first)];
                return true;
            }
            index += c;
            first = (first + c) << 1;
            code <<= 1;
        }
        return false;
    }
};

inline std::string Compress(const std::string& input) {
    const uint8_t* data = reinterpret_cast<const uint8_t*>(input.data());
    const size_t n = input.size();

    BitWriter bw;
    bw.out.reserve(n / 4 + 64);

    static constexpr uint8_t kHdr[10] = { 0x1f, 0x8b, 0x08, 0x00, 0, 0, 0, 0, 0, 0x03 };
    bw.out.append(reinterpret_cast<const char*>(kHdr), 10);

    // Deflate single final block, fixed Huffman (BFINAL=1, BTYPE=01)
    bw.putBits(1, 1);
    bw.putBits(1, 2);

    constexpr int kWinSize = 32768;
    constexpr int kWinMask = kWinSize - 1;
    constexpr int kHashSize = 32768;
    constexpr int kHashMask = kHashSize - 1;
    constexpr int kMaxChain = 64;

    std::vector<int> head(kHashSize, -1);
    std::vector<int> prev(kWinSize, -1);

    auto hash3 = [&](size_t pos) -> int {
        return ((static_cast<int>(data[pos]) << 10) ^
                (static_cast<int>(data[pos + 1]) << 5) ^
                 static_cast<int>(data[pos + 2])) & kHashMask;
    };

    auto insertHash = [&](size_t pos) {
        if (pos + 2 >= n) return;
        int h = hash3(pos);
        prev[pos & kWinMask] = head[h];
        head[h] = static_cast<int>(pos);
    };

    auto findMatch = [&](size_t pos, int& outDist) -> int {
        if (pos + 2 >= n) return 0;
        int h = hash3(pos);
        int cur = head[h];
        int bestLen = 2;
        int bestDist = 0;
        int maxLen = static_cast<int>(std::min<size_t>(258, n - pos));
        int minPos = (pos > static_cast<size_t>(kWinSize)) ? static_cast<int>(pos - kWinSize) : 0;

        for (int steps = 0; cur >= minPos && steps < kMaxChain; ++steps) {
            if (data[cur + bestLen] == data[pos + bestLen] &&
                data[cur] == data[pos] &&
                data[cur + 1] == data[pos + 1] &&
                data[cur + 2] == data[pos + 2]) {
                int len = 3;
                while (len < maxLen && data[cur + len] == data[pos + len]) ++len;
                if (len > bestLen) {
                    bestLen = len;
                    bestDist = static_cast<int>(pos - static_cast<size_t>(cur));
                    if (bestLen == maxLen) break;
                }
            }
            int next = prev[cur & kWinMask];
            if (next >= cur) break;
            cur = next;
        }
        if (bestLen >= 3) {
            outDist = bestDist;
            return bestLen;
        }
        return 0;
    };

    size_t pos = 0;
    while (pos < n) {
        int dist = 0;
        int len = findMatch(pos, dist);
        insertHash(pos);

        if (len >= 3 && len < 128 && pos + 1 < n) {
            int nextDist = 0;
            int nextLen = findMatch(pos + 1, nextDist);
            if (nextLen > len + 1) {
                bw.emitFixedLitLen(data[pos]);
                ++pos;
                continue;
            }
        }

        if (len >= 3) {
            int lc = 28;
            for (int i = 0; i < 29; ++i) {
                if (i == 28 || len < kLenBase[i + 1]) { lc = i; break; }
            }
            bw.emitFixedLitLen(257 + lc);
            if (kLenExtra[lc] > 0)
                bw.putBits(static_cast<uint32_t>(len - kLenBase[lc]), kLenExtra[lc]);

            int dc = 29;
            for (int i = 0; i < 30; ++i) {
                if (i == 29 || dist < kDistBase[i + 1]) { dc = i; break; }
            }
            bw.putBitsRev(static_cast<uint32_t>(dc), 5);
            if (kDistExtra[dc] > 0)
                bw.putBits(static_cast<uint32_t>(dist - kDistBase[dc]), kDistExtra[dc]);

            for (int k = 1; k < len; ++k) insertHash(pos + k);
            pos += static_cast<size_t>(len);
        } else {
            bw.emitFixedLitLen(data[pos]);
            ++pos;
        }
    }

    bw.emitFixedLitLen(256);
    bw.flushByte();

    uint32_t crc = Crc32(data, n);
    uint32_t isize = static_cast<uint32_t>(n & 0xFFFFFFFFu);
    for (int i = 0; i < 4; ++i) bw.out.push_back(static_cast<char>((crc >> (8 * i)) & 0xFFu));
    for (int i = 0; i < 4; ++i) bw.out.push_back(static_cast<char>((isize >> (8 * i)) & 0xFFu));
    return bw.out;
}

inline bool Decompress(const std::string& gz, std::string& out, size_t maxOutBytes = 200u * 1024u * 1024u) {
    out.clear();
    if (gz.size() < 18) return false;
    const uint8_t* d = reinterpret_cast<const uint8_t*>(gz.data());
    if (d[0] != 0x1f || d[1] != 0x8b || d[2] != 8) return false;
    uint8_t flg = d[3];
    size_t pos = 10;
    if (flg & 0x04) {
        if (pos + 2 > gz.size() - 8) return false;
        uint16_t xlen = static_cast<uint16_t>(d[pos] | (d[pos + 1] << 8));
        pos += 2 + xlen;
    }
    if (flg & 0x08) {
        while (pos < gz.size() - 8 && d[pos] != 0) ++pos;
        if (pos >= gz.size() - 8) return false;
        ++pos;
    }
    if (flg & 0x10) {
        while (pos < gz.size() - 8 && d[pos] != 0) ++pos;
        if (pos >= gz.size() - 8) return false;
        ++pos;
    }
    if (flg & 0x02) pos += 2;
    if (pos > gz.size() - 8) return false;

    static constexpr int kCodeLenOrder[19] = {
        16,17,18,0,8,7,9,6,10,5,11,4,12,3,13,2,14,1,15
    };

    InflateBitReader br{ d + pos, gz.size() - pos - 8, 0, 0, 0 };
    out.reserve(gz.size() * 4);

    uint32_t bfinal = 0;
    do {
        uint32_t btype = 0;
        if (!br.readBits(1, bfinal) || !br.readBits(2, btype)) return false;

        if (btype == 0) {
            br.alignByte();
            uint8_t b0 = 0, b1 = 0, b2 = 0, b3 = 0;
            if (!br.readByteAligned(b0) || !br.readByteAligned(b1) ||
                !br.readByteAligned(b2) || !br.readByteAligned(b3)) return false;
            uint16_t len = static_cast<uint16_t>(b0 | (b1 << 8));
            uint16_t nlen = static_cast<uint16_t>(b2 | (b3 << 8));
            if (static_cast<uint16_t>(len ^ 0xFFFFu) != nlen) return false;
            if (out.size() + len > maxOutBytes) return false;
            for (uint16_t i = 0; i < len; ++i) {
                uint8_t ch = 0;
                if (!br.readByteAligned(ch)) return false;
                out.push_back(static_cast<char>(ch));
            }
        } else if (btype == 1 || btype == 2) {
            InflateHuffman litLenTree, distTree;
            if (btype == 1) {
                int ll[288];
                for (int i = 0; i <= 143; ++i) ll[i] = 8;
                for (int i = 144; i <= 255; ++i) ll[i] = 9;
                for (int i = 256; i <= 279; ++i) ll[i] = 7;
                for (int i = 280; i <= 287; ++i) ll[i] = 8;
                int dl[32];
                for (int i = 0; i < 32; ++i) dl[i] = 5;
                if (!litLenTree.build(ll, 288) || !distTree.build(dl, 32)) return false;
            } else {
                uint32_t hlitRaw = 0, hdistRaw = 0, hclenRaw = 0;
                if (!br.readBits(5, hlitRaw) || !br.readBits(5, hdistRaw) || !br.readBits(4, hclenRaw))
                    return false;
                int hlit = static_cast<int>(hlitRaw) + 257;
                int hdist = static_cast<int>(hdistRaw) + 1;
                int hclen = static_cast<int>(hclenRaw) + 4;
                if (hlit > 286 || hdist > 30) return false;

                int clLens[19] = {};
                for (int i = 0; i < hclen; ++i) {
                    uint32_t v = 0;
                    if (!br.readBits(3, v)) return false;
                    clLens[kCodeLenOrder[i]] = static_cast<int>(v);
                }
                InflateHuffman clTree;
                if (!clTree.build(clLens, 19)) return false;

                std::vector<int> lens(static_cast<size_t>(hlit + hdist), 0);
                int idx = 0;
                while (idx < hlit + hdist) {
                    int sym = 0;
                    if (!clTree.decode(br, sym)) return false;
                    if (sym < 16) {
                        lens[idx++] = sym;
                    } else if (sym == 16) {
                        if (idx == 0) return false;
                        uint32_t rep = 0;
                        if (!br.readBits(2, rep)) return false;
                        int cnt = static_cast<int>(rep) + 3;
                        int val = lens[idx - 1];
                        if (idx + cnt > hlit + hdist) return false;
                        while (cnt--) lens[idx++] = val;
                    } else if (sym == 17) {
                        uint32_t rep = 0;
                        if (!br.readBits(3, rep)) return false;
                        int cnt = static_cast<int>(rep) + 3;
                        if (idx + cnt > hlit + hdist) return false;
                        while (cnt--) lens[idx++] = 0;
                    } else if (sym == 18) {
                        uint32_t rep = 0;
                        if (!br.readBits(7, rep)) return false;
                        int cnt = static_cast<int>(rep) + 11;
                        if (idx + cnt > hlit + hdist) return false;
                        while (cnt--) lens[idx++] = 0;
                    } else {
                        return false;
                    }
                }
                if (!litLenTree.build(lens.data(), hlit) ||
                    !distTree.build(lens.data() + hlit, hdist)) return false;
            }

            for (;;) {
                int sym = 0;
                if (!litLenTree.decode(br, sym)) return false;
                if (sym < 256) {
                    if (out.size() + 1 > maxOutBytes) return false;
                    out.push_back(static_cast<char>(sym));
                } else if (sym == 256) {
                    break;
                } else if (sym <= 285) {
                    int lc = sym - 257;
                    uint32_t extra = 0;
                    if (kLenExtra[lc] > 0 && !br.readBits(kLenExtra[lc], extra)) return false;
                    size_t len = static_cast<size_t>(kLenBase[lc]) + extra;

                    int dc = 0;
                    if (!distTree.decode(br, dc) || dc < 0 || dc >= 30) return false;
                    uint32_t dextra = 0;
                    if (kDistExtra[dc] > 0 && !br.readBits(kDistExtra[dc], dextra)) return false;
                    size_t dist = static_cast<size_t>(kDistBase[dc]) + dextra;
                    if (dist == 0 || dist > out.size() || out.size() + len > maxOutBytes) return false;

                    for (size_t i = 0; i < len; ++i)
                        out.push_back(out[out.size() - dist]);
                } else {
                    return false;
                }
            }
        } else {
            return false;
        }
    } while (!bfinal);

    const uint8_t* tr = d + (gz.size() - 8);
    uint32_t expCrc = static_cast<uint32_t>(tr[0])
                    | (static_cast<uint32_t>(tr[1]) << 8)
                    | (static_cast<uint32_t>(tr[2]) << 16)
                    | (static_cast<uint32_t>(tr[3]) << 24);
    uint32_t expSize = static_cast<uint32_t>(tr[4])
                     | (static_cast<uint32_t>(tr[5]) << 8)
                     | (static_cast<uint32_t>(tr[6]) << 16)
                     | (static_cast<uint32_t>(tr[7]) << 24);
    uint32_t gotCrc = Crc32(reinterpret_cast<const uint8_t*>(out.data()), out.size());
    uint32_t gotSize = static_cast<uint32_t>(out.size() & 0xFFFFFFFFu);
    return gotCrc == expCrc && gotSize == expSize;
}

} // namespace gzip_util
