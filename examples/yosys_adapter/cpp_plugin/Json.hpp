#pragma once

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstdlib>
#include <functional>
#include <iomanip>
#include <limits>
#include <map>
#include <memory>
#include <sstream>
#include <stdexcept>
#include <string>
#include <variant>
#include <vector>

namespace ngb {

// Small, deliberately bounded JSON value. No host SDK or third-party dependency.
class Json {
public:
    using Object = std::map<std::string, Json>;
    using Array = std::vector<Json>;
    static constexpr std::size_t MaxBytes = 32 * 1024 * 1024;
    static constexpr std::size_t MaxValues = 1000000;
    static constexpr std::size_t MaxText = 8388608;
    static constexpr std::int64_t MaxInteger = 9007199254740991LL;

    Json() : value_(nullptr) {}
    Json(std::nullptr_t) : value_(nullptr) {}
    Json(bool value) : value_(value) {}
    Json(int value) : value_(std::int64_t(value)) {}
    Json(unsigned value) : value_(std::int64_t(value)) {}
    Json(std::int64_t value) : value_(value) { if (value < -MaxInteger || value > MaxInteger) Fail(); }
    Json(std::uint64_t value) : value_(std::int64_t(value)) { if (value > std::uint64_t(MaxInteger)) Fail(); }
    Json(double value) : value_(value) { if (!std::isfinite(value)) Fail(); }
    Json(const char* value) : value_(std::string(value)) {}
    Json(std::string value) : value_(std::move(value)) {}
    Json(Object value) : value_(std::move(value)) {}
    Json(Array value) : value_(std::move(value)) {}

    bool IsNull() const { return std::holds_alternative<std::nullptr_t>(value_); }
    bool IsBool() const { return std::holds_alternative<bool>(value_); }
    bool IsInt() const { return std::holds_alternative<std::int64_t>(value_); }
    bool IsNumber() const { return IsInt() || std::holds_alternative<double>(value_); }
    bool IsString() const { return std::holds_alternative<std::string>(value_); }
    bool IsFrozenArray() const { return std::holds_alternative<FrozenArray>(value_); }
    bool IsArray() const { return std::holds_alternative<Array>(value_) || IsFrozenArray(); }
    bool IsObject() const { return std::holds_alternative<Object>(value_); }
    bool AsBool() const { return std::get<bool>(value_); }
    std::int64_t AsInt() const { return std::get<std::int64_t>(value_); }
    double AsNumber() const { return IsInt() ? double(AsInt()) : std::get<double>(value_); }
    const std::string& AsString() const { return std::get<std::string>(value_); }
    const Array& AsArray() const {
        if (const auto* frozen = std::get_if<FrozenArray>(&value_)) {
            static const Array empty; // A moved-from owner has no elements.
            return *frozen ? **frozen : empty;
        }
        return std::get<Array>(value_);
    }
    Array& AsArray() {
        // A caller can copy an acquired module and edit it. Never grant a
        // mutable reference to a published vector, even for its last owner.
        if (const auto* frozen = std::get_if<FrozenArray>(&value_))
            value_ = *frozen ? Array(**frozen) : Array{};
        return std::get<Array>(value_);
    }
    const Object& AsObject() const { return std::get<Object>(value_); }
    Object& AsObject() { return std::get<Object>(value_); }
    const Json& At(const std::string& key) const { return AsObject().at(key); }
    Json& At(const std::string& key) { return AsObject().at(key); }
    Json& operator[](const std::string& key) { return AsObject()[key]; }
    bool Contains(const std::string& key) const { return IsObject() && AsObject().count(key); }
    bool operator==(const Json& other) const {
        if (IsArray() && other.IsArray()) return AsArray() == other.AsArray();
        return value_ == other.value_;
    }
    bool operator!=(const Json& other) const { return !(*this == other); }
    static std::size_t TextLength(const std::string& value) { return Utf16Length(value); }

    static Json Parse(const std::string& text) {
        if (text.size() > MaxBytes) Fail();
        Parser parser(text);
        auto value = parser.Value(0);
        parser.Space();
        if (parser.position_ != text.size()) Fail();
        return value;
    }
    std::string Dump() const {
        std::string result;
        std::size_t values = 0, text = 0;
        Encode(*this, result, values, text, 0);
        return result;
    }
    std::string Dump(const std::function<void()>& checkpoint) const {
        if (checkpoint) checkpoint();
        std::string result;
        std::size_t values = 0, text = 0;
        Encode(*this, result, values, text, 0, &checkpoint);
        if (checkpoint) checkpoint();
        return result;
    }
    // Serialize one object-valued envelope field from an immutable base plus
    // small explicit overrides. No raw JSON fragment or mutable alias escapes;
    // envelope and projected object share exactly the ordinary Encode budgets.
    static std::string DumpWithObjectFieldProjection(const Json& envelope, const std::string& field,
        const Json& object, const Object& overrides, const std::function<void()>& checkpoint = {}) {
        if (!envelope.IsObject() || !envelope.Contains(field) || !object.IsObject()) Fail();
        if (checkpoint) checkpoint();
        std::string output = "{";
        std::size_t values = 1, text = 0;
        bool comma = false;
        for (const auto& entry : envelope.AsObject()) {
            if (comma) output += ',';
            comma = true; EncodeKey(entry.first, output, text);
            if (entry.first == field) Encode(object, output, values, text, 1, &checkpoint, &overrides);
            else Encode(entry.second, output, values, text, 1, &checkpoint);
        }
        output += '}';
        if (output.size() > MaxBytes) Fail();
        if (checkpoint) checkpoint();
        return output;
    }
    // Conservative retained-size accounting, including map/vector allocation overhead.
    std::size_t EstimatedBytes() const {
        std::size_t bytes = sizeof(Json) + 32;
        if (IsString()) return bytes + AsString().capacity();
        if (IsArray()) {
            if (IsFrozenArray()) bytes += sizeof(Array) + 4 * sizeof(void*);
            for (const auto& item : AsArray()) bytes += item.EstimatedBytes();
        }
        if (IsObject()) { for (const auto& entry : AsObject()) bytes += 96 + entry.first.capacity() + entry.second.EstimatedBytes(); }
        return bytes;
    }

private:
    friend class SnapshotCatalog;
    using FrozenArray = std::shared_ptr<const Array>;
    std::variant<std::nullptr_t, bool, std::int64_t, double, std::string, Object, Array, FrozenArray> value_;

    // Sharing requires exact contents, including order and the sign of a
    // floating-point zero, which ordinary JSON equality need not distinguish.
    static bool SamePayload(const Json& left, const Json& right) {
        if (left.IsArray()) {
            if (!right.IsArray()) return false;
            const auto& a = left.AsArray();
            const auto& b = right.AsArray();
            return a.size() == b.size() && std::equal(a.begin(), a.end(), b.begin(), SamePayload);
        }
        if (left.IsObject()) {
            if (!right.IsObject()) return false;
            const auto& a = left.AsObject();
            const auto& b = right.AsObject();
            return a.size() == b.size() && std::equal(a.begin(), a.end(), b.begin(), [](const auto& x, const auto& y) {
                return x.first == y.first && SamePayload(x.second, y.second);
            });
        }
        if (left.value_ != right.value_) return false;
        return !std::holds_alternative<double>(left.value_) || std::signbit(left.AsNumber()) == std::signbit(right.AsNumber());
    }
    // Only the catalog freezes validated module fields. Parser arrays and
    // ordinary mutable JSON copies keep their original value semantics.
    void FreezeArrays(const Json* previous) {
        for (auto& field : AsObject()) {
            auto& current = field.second;
            auto* values = std::get_if<Array>(&current.value_);
            if (!values || values->empty()) continue;
            if (previous && previous->Contains(field.first)) {
                const auto& prior = previous->At(field.first);
                if (prior.IsFrozenArray() && SamePayload(current, prior)) {
                    current.value_ = std::get<FrozenArray>(prior.value_);
                    continue;
                }
            }
            current.value_ = std::make_shared<const Array>(std::move(*values));
        }
    }
    [[noreturn]] static void Fail() { throw std::invalid_argument("Invalid or oversized JSON"); }
    static bool Forbidden(const std::string& key) { return key == "__proto__" || key == "constructor" || key == "prototype"; }
    static std::size_t Utf16Length(const std::string& text) {
        std::size_t count = 0;
        for (std::size_t i = 0; i < text.size();) {
            const auto first = static_cast<unsigned char>(text[i++]);
            std::uint32_t cp = first;
            unsigned following = 0;
            if (first < 0x80) {}
            else if (first >= 0xc2 && first <= 0xdf) { cp = first & 31; following = 1; }
            else if (first >= 0xe0 && first <= 0xef) { cp = first & 15; following = 2; }
            else if (first >= 0xf0 && first <= 0xf4) { cp = first & 7; following = 3; }
            else Fail();
            if (i + following > text.size()) Fail();
            for (unsigned j = 0; j < following; ++j) {
                const auto next = static_cast<unsigned char>(text[i++]);
                if ((next & 0xc0) != 0x80) Fail();
                cp = (cp << 6) | (next & 63);
            }
            if ((following == 1 && cp < 0x80) || (following == 2 && cp < 0x800) ||
                (following == 3 && cp < 0x10000) || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) Fail();
            count += cp > 0xffff ? 2 : 1;
        }
        return count;
    }
    static void CheckText(const std::string& value, std::size_t& total) {
        const auto count = Utf16Length(value);
        if (count > 65536 || count > MaxText - total) Fail();
        total += count;
    }
    static void Quote(const std::string& text, std::string& output) {
        output += '"';
        constexpr char hex[] = "0123456789abcdef";
        std::size_t runStart = 0;
        for (std::size_t index = 0; index < text.size(); ++index) {
            const auto ch = static_cast<unsigned char>(text[index]);
            // CheckText already validated UTF-8/UTF-16 before Quote. All bytes
            // outside JSON's escape set can be copied together, including the
            // unchanged bytes of a validated multibyte character.
            if (ch >= 32 && ch != '"' && ch != '\\') continue;
            if (runStart < index) output.append(text.data() + runStart, index - runStart);
            if (ch == '"' || ch == '\\') { output += '\\'; output += char(ch); }
            else { output += "\\u00"; output += hex[ch >> 4]; output += hex[ch & 15]; }
            runStart = index + 1;
        }
        if (runStart < text.size()) output.append(text.data() + runStart, text.size() - runStart);
        output += '"';
    }
    static void EncodeKey(const std::string& key, std::string& output, std::size_t& text) {
        if (Forbidden(key)) Fail();
        CheckText(key, text); Quote(key, output); output += ':';
    }
    static void Encode(const Json& value, std::string& output, std::size_t& values, std::size_t& text, unsigned depth,
        const std::function<void()>* checkpoint = nullptr, const Object* overrides = nullptr) {
        if (++values > MaxValues || depth > 64 || output.size() > MaxBytes) Fail();
        if ((values & 63) == 0 && checkpoint && *checkpoint) (*checkpoint)();
        if (value.IsNull()) output += "null";
        else if (value.IsBool()) output += value.AsBool() ? "true" : "false";
        else if (value.IsInt()) output += std::to_string(value.AsInt());
        else if (value.IsNumber()) {
            std::ostringstream stream;
            stream.imbue(std::locale::classic());
            stream << std::setprecision(17) << value.AsNumber(); output += stream.str();
        } else if (value.IsString()) { CheckText(value.AsString(), text); Quote(value.AsString(), output); }
        else if (value.IsArray()) {
            if (value.AsArray().size() > 200000) Fail();
            output += '['; bool comma = false;
            for (const auto& item : value.AsArray()) { if (comma) output += ','; comma = true; Encode(item, output, values, text, depth + 1, checkpoint); }
            output += ']';
        } else {
            output += '{'; bool comma = false;
            const auto& base = value.AsObject();
            if (!overrides) {
                for (const auto& entry : base) {
                    if (comma) output += ',';
                    comma = true; EncodeKey(entry.first, output, text);
                    Encode(entry.second, output, values, text, depth + 1, checkpoint);
                }
            } else {
                auto baseItem = base.begin(), overlayItem = overrides->begin();
                while (baseItem != base.end() || overlayItem != overrides->end()) {
                    const Object::value_type* entry;
                    if (overlayItem != overrides->end() && (baseItem == base.end() || overlayItem->first <= baseItem->first)) {
                        entry = &*overlayItem++;
                        if (baseItem != base.end() && baseItem->first == entry->first) ++baseItem;
                    } else entry = &*baseItem++;
                    if (comma) output += ',';
                    comma = true; EncodeKey(entry->first, output, text);
                    Encode(entry->second, output, values, text, depth + 1, checkpoint);
                }
            }
            output += '}';
        }
        if (output.size() > MaxBytes) Fail();
    }
    class Parser {
    public:
        explicit Parser(const std::string& text) : text_(text) {}
        std::size_t position_ = 0;
        void Space() { while (position_ < text_.size() && (text_[position_] == ' ' || text_[position_] == '\n' || text_[position_] == '\r' || text_[position_] == '\t')) ++position_; }
        Json Value(unsigned depth) {
            Space();
            if (++values_ > MaxValues || depth > 64 || position_ >= text_.size()) Fail();
            const char ch = text_[position_];
            if (ch == '"') return String();
            if (ch == '{') {
                ++position_; Object object; Space();
                if (Take('}')) return object;
                do {
                    Space(); if (position_ >= text_.size() || text_[position_] != '"') Fail();
                    auto key = String();
                    if (Forbidden(key) || object.count(key)) Fail();
                    Space(); if (!Take(':')) Fail();
                    object.emplace(std::move(key), Value(depth + 1)); Space();
                    if (Take('}')) return object;
                } while (Take(','));
                Fail();
            }
            if (ch == '[') {
                ++position_; Array array; Space(); if (Take(']')) return array;
                do {
                    if (array.size() >= 200000) Fail();
                    array.push_back(Value(depth + 1)); Space(); if (Take(']')) return array;
                } while (Take(','));
                Fail();
            }
            if (ch == 'n') { Literal("null"); return nullptr; }
            if (ch == 't') { Literal("true"); return true; }
            if (ch == 'f') { Literal("false"); return false; }
            return Number();
        }
    private:
        const std::string& text_;
        std::size_t values_ = 0, characters_ = 0;
        bool Take(char ch) { if (position_ < text_.size() && text_[position_] == ch) { ++position_; return true; } return false; }
        void Literal(const char* text) { while (*text) { if (!Take(*text++)) Fail(); } }
        unsigned Hex() {
            unsigned value = 0;
            for (unsigned i = 0; i < 4; ++i) {
                if (position_ >= text_.size()) Fail();
                char ch = text_[position_++]; value <<= 4;
                if (ch >= '0' && ch <= '9') value += ch - '0';
                else if (ch >= 'a' && ch <= 'f') value += ch - 'a' + 10;
                else if (ch >= 'A' && ch <= 'F') value += ch - 'A' + 10;
                else Fail();
            }
            return value;
        }
        static void AppendUtf8(std::string& out, unsigned cp) {
            if (cp < 0x80) out += char(cp);
            else if (cp < 0x800) { out += char(0xc0 | (cp >> 6)); out += char(0x80 | (cp & 63)); }
            else if (cp < 0x10000) { out += char(0xe0 | (cp >> 12)); out += char(0x80 | ((cp >> 6) & 63)); out += char(0x80 | (cp & 63)); }
            else { out += char(0xf0 | (cp >> 18)); out += char(0x80 | ((cp >> 12) & 63)); out += char(0x80 | ((cp >> 6) & 63)); out += char(0x80 | (cp & 63)); }
        }
        std::string String() {
            if (!Take('"')) Fail();
            std::string out;
            while (position_ < text_.size()) {
                auto ch = static_cast<unsigned char>(text_[position_++]);
                if (ch == '"') { CheckText(out, characters_); return out; }
                if (ch < 32) Fail();
                if (ch != '\\') { out += char(ch); }
                else {
                    if (position_ >= text_.size()) Fail();
                    const char escape = text_[position_++];
                    if (escape == '"' || escape == '\\' || escape == '/') out += escape;
                    else if (escape == 'b') out += '\b';
                    else if (escape == 'f') out += '\f';
                    else if (escape == 'n') out += '\n';
                    else if (escape == 'r') out += '\r';
                    else if (escape == 't') out += '\t';
                    else if (escape == 'u') {
                        unsigned cp = Hex();
                        if (cp >= 0xd800 && cp <= 0xdbff) {
                            if (!Take('\\') || !Take('u')) Fail();
                            const unsigned low = Hex(); if (low < 0xdc00 || low > 0xdfff) Fail();
                            cp = 0x10000 + ((cp - 0xd800) << 10) + low - 0xdc00;
                        } else if (cp >= 0xdc00 && cp <= 0xdfff) Fail();
                        AppendUtf8(out, cp);
                    } else Fail();
                }
                if (out.size() > 4 * 65536) Fail();
            }
            Fail();
        }
        Json Number() {
            const auto begin = position_; Take('-');
            if (!Take('0')) {
                if (position_ >= text_.size() || text_[position_] < '1' || text_[position_] > '9') Fail();
                while (position_ < text_.size() && text_[position_] >= '0' && text_[position_] <= '9') ++position_;
            }
            bool integral = true;
            if (Take('.')) {
                integral = false; const auto decimal = position_;
                while (position_ < text_.size() && text_[position_] >= '0' && text_[position_] <= '9') ++position_;
                if (position_ == decimal) Fail();
            }
            if (Take('e') || Take('E')) {
                integral = false; if (!Take('+')) Take('-'); const auto exponent = position_;
                while (position_ < text_.size() && text_[position_] >= '0' && text_[position_] <= '9') ++position_;
                if (position_ == exponent) Fail();
            }
            if (position_ - begin > 128) Fail();
            const auto spelling = text_.substr(begin, position_ - begin);
            try {
                if (integral) return Json(std::int64_t(std::stoll(spelling)));
                std::istringstream input(spelling); input.imbue(std::locale::classic()); double result = 0;
                input >> result; if (!input || !input.eof() || !std::isfinite(result)) Fail();
                // JSON Schema integer is mathematical, including 1.0 and 1e0.
                if (std::floor(result) == result && std::abs(result) <= double(MaxInteger)) return Json(std::int64_t(result));
                return Json(result);
            } catch (const std::exception&) { Fail(); }
        }
    };
};

} // namespace ngb
