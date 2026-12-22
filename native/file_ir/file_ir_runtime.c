// One input per process. Only embedded ES modules, stdin and stdout are
// available to the parser. No JS filesystem, shell or native module loader.
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#ifdef _WIN32
#include <fcntl.h>
#include <io.h>
#endif
#include "quickjs.h"
#include "zlib.h"

struct module { const char *name; const unsigned char *data; size_t size; };
#include "parser_modules.h"

enum { block = 65536 };
struct input {
    z_stream stream;
    unsigned char raw[block], decoded[block + 4];
    unsigned char repaired[3 * (block + 4)];
    size_t pending;
    int64_t consumed;
    int initialized, first, done, status;
};

static JSModuleDef *load_module(JSContext *ctx, const char *name, void *unused) {
    (void)unused;
    for (size_t i = 0; i < sizeof(modules) / sizeof(*modules); ++i) {
        const struct module *m = &modules[i];
        if (strcmp(name, m->name)) continue;
        JSValue result = JS_Eval(ctx, (const char *)m->data, m->size, name,
                                 JS_EVAL_TYPE_MODULE | JS_EVAL_FLAG_COMPILE_ONLY);
        if (JS_IsException(result)) return NULL;
        JSModuleDef *def = JS_VALUE_GET_PTR(result);
        JS_FreeValue(ctx, result);
        return def;
    }
    JS_ThrowReferenceError(ctx, "Unknown parser module: %s", name);
    return NULL;
}

static JSValue encode_utf8(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    (void)self;
    size_t length;
    const char *s = JS_ToCStringLen(ctx, &length, argc ? argv[0] : JS_UNDEFINED);
    if (!s) return JS_EXCEPTION;
    JSValue bytes = JS_NewUint8ArrayCopy(ctx, (const uint8_t *)s, length);
    JS_FreeCString(ctx, s);
    return bytes;
}

// Cell Config copies validated records. This buffer lives entirely inside
// the runtime and never contains executable bytecode or external bytes.
static JSValue clone_record(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    (void)self;
    size_t len;
    uint8_t *data = JS_WriteObject(ctx, &len, argc ? argv[0] : JS_UNDEFINED, JS_WRITE_OBJ_REFERENCE);
    if (!data) return JS_EXCEPTION;
    JSValue result = JS_ReadObject(ctx, data, len, JS_READ_OBJ_REFERENCE);
    js_free(ctx, data);
    return result;
}

static JSValue publish(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    (void)self;
    struct input *in = JS_GetContextOpaque(ctx);
    size_t length;
    const char *s = JS_ToCStringLen(ctx, &length, argc ? argv[0] : JS_UNDEFINED);
    if (!s) return JS_EXCEPTION;
    int ok = length <= 256 * 1024 + 128 && fwrite(s, 1, length, stdout) == length &&
             fputc('\n', stdout) != EOF && fflush(stdout) == 0;
    JS_FreeCString(ctx, s);
    if (!ok) return JS_ThrowInternalError(ctx, "Cannot write result frame");
    if (argc >= 2 && JS_ToBool(ctx, argv[1])) in->status = 1;
    return JS_UNDEFINED;
}

// Keep an incomplete Unicode sequence until the next inflate/read.
static size_t incomplete(const unsigned char *s, size_t n) {
    size_t start = n;
    while (start && n - start < 3 && (s[start - 1] & 0xc0) == 0x80) --start;
    if (!start) return 0;
    unsigned char c = s[--start];
    size_t width = c < 0xc2 || c > 0xf4 ? 1 : c < 0xe0 ? 2 : c < 0xf0 ? 3 : 4;
    return n - start < width ? n - start : 0;
}

// QuickJS permits surrogate encodings in JS_NewStringLen. File inputs follow
// TextDecoder instead: emit U+FFFD per invalid prefix and retry the first
// non-continuation byte. Avoid copying well-formed input.
static JSValue decode_utf8(JSContext *ctx, struct input *in, size_t skip, size_t size) {
    const unsigned char *s = in->decoded;
    size_t start = skip, used = 0, i = skip;
    while (i < size) {
        size_t begin = i;
        unsigned char c = s[i++];
        if (c < 0x80) continue;
        unsigned width = c < 0xc2 || c > 0xf4 ? 0 : c < 0xe0 ? 2 : c < 0xf0 ? 3 : 4;
        unsigned low = c == 0xe0 ? 0xa0 : c == 0xf0 ? 0x90 : 0x80;
        unsigned high = c == 0xed ? 0x9f : c == 0xf4 ? 0x8f : 0xbf;
        while (i - begin < width && i < size && s[i] >= low && s[i] <= high) {
            ++i;
            low = 0x80;
            high = 0xbf;
        }
        if (i - begin == width) continue;
        memcpy(in->repaired + used, s + start, begin - start);
        used += begin - start;
        memcpy(in->repaired + used, "\xef\xbf\xbd", 3);
        used += 3;
        start = i;
    }
    if (!used) return JS_NewStringLen(ctx, (const char *)s + skip, size - skip);
    memcpy(in->repaired + used, s + start, size - start);
    return JS_NewStringLen(ctx, (const char *)in->repaired, used + size - start);
}

static JSValue read_input(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    (void)self;
    struct input *in = JS_GetContextOpaque(ctx);
    int64_t size;
    if (argc != 2 || JS_ToInt64(ctx, &size, argv[1]) || size < in->consumed)
        return JS_ThrowTypeError(ctx, "Invalid input size");
    if (in->done) return JS_NULL;
    const int gzip = JS_ToBool(ctx, argv[0]);
    z_stream *stream = &in->stream;
    if (gzip && !in->initialized) {
        if (inflateInit2(stream, 16 + MAX_WBITS) != Z_OK)
            return JS_ThrowInternalError(ctx, "Cannot initialize gzip");
        in->initialized = 1;
    }
    stream->next_out = in->decoded + in->pending;
    stream->avail_out = block;
    do {
        if (!stream->avail_in && in->consumed < size) {
            size_t count = size - in->consumed < block ? (size_t)(size - in->consumed) : block;
            if (fread(in->raw, 1, count, stdin) != count)
                return JS_ThrowTypeError(ctx, "Truncated input");
            in->consumed += (int64_t)count;
            stream->next_in = in->raw;
            stream->avail_in = (uInt)count;
        }
        if (gzip) {
            int rc = inflate(stream, Z_NO_FLUSH);
            if (rc != Z_OK && rc != Z_STREAM_END)
                return JS_ThrowTypeError(ctx, "Invalid or incomplete gzip stream");
            in->done = rc == Z_STREAM_END;
        } else {
            memcpy(stream->next_out, in->raw, stream->avail_in);
            stream->avail_out -= stream->avail_in;
            stream->avail_in = 0;
            in->done = in->consumed == size;
        }
    } while (!in->done && stream->avail_out);
    if (in->done && (stream->avail_in || in->consumed != size || fgetc(stdin) != EOF || ferror(stdin)))
        return JS_ThrowTypeError(ctx, "Unexpected input length");
    const size_t used = block - stream->avail_out;
    const size_t total = used + in->pending;
    in->pending = in->done ? 0 : incomplete(in->decoded, total);
    const size_t ready = total - in->pending;
    const size_t skip = in->first && ready >= 3 && !memcmp(in->decoded, "\xef\xbb\xbf", 3) ? 3 : 0;
    in->first = 0;
    JSValue text = decode_utf8(ctx, in, skip, ready);
    if (JS_IsException(text)) return text;
    memmove(in->decoded, in->decoded + ready, in->pending);
    JSValue result = JS_NewObject(ctx);
    if (JS_IsException(result)) { JS_FreeValue(ctx, text); return result; }
    JS_SetPropertyStr(ctx, result, "text", text);
    JS_SetPropertyStr(ctx, result, "length", JS_NewInt32(ctx, (int)used));
    return result;
}

static int run_parser(JSContext *ctx, struct input *in) {
    char header[65536];
    if (!fgets(header, sizeof(header), stdin) || !strchr(header, '\n')) return 2;
    JS_SetContextOpaque(ctx, in);
    JSValue global = JS_GetGlobalObject(ctx);
    JS_SetPropertyStr(ctx, global, "inputDescriptor", JS_NewString(ctx, header));
    JS_SetPropertyStr(ctx, global, "encodeUtf8", JS_NewCFunction(ctx, encode_utf8, "encodeUtf8", 1));
    JS_SetPropertyStr(ctx, global, "structuredClone", JS_NewCFunction(ctx, clone_record, "structuredClone", 1));
    JS_SetPropertyStr(ctx, global, "readInput", JS_NewCFunction(ctx, read_input, "readInput", 2));
    JS_SetPropertyStr(ctx, global, "publish", JS_NewCFunction(ctx, publish, "publish", 2));
    JS_FreeValue(ctx, global);
    static const char bootstrap[] = "globalThis.TextEncoder = class { encode(text) { return encodeUtf8(text); } };";
    JSValue init = JS_Eval(ctx, bootstrap, sizeof(bootstrap) - 1, "bootstrap.js", JS_EVAL_TYPE_GLOBAL);
    if (JS_IsException(init)) return 2;
    JS_FreeValue(ctx, init);
    static const char entry[] = "import './native/file_ir/parse_input.js';";
    JSValue result = JS_Eval(ctx, entry, sizeof(entry) - 1, "entry.js", JS_EVAL_TYPE_MODULE);
    int failed = JS_IsException(result) ||
        (JS_IsPromise(result) && JS_PromiseState(ctx, result) != JS_PROMISE_FULFILLED);
    JS_FreeValue(ctx, result);
    if (in->initialized) inflateEnd(&in->stream);
    return failed ? 2 : in->status;
}

void NgbPrintFileIrLicenses(void) {
    puts(parser_licenses);
}

int NgbRunFileIr(void) {
#ifdef _WIN32
    _setmode(_fileno(stdin), _O_BINARY);
    _setmode(_fileno(stdout), _O_BINARY);
#endif
    JSRuntime *rt = JS_NewRuntime();
    if (!rt) return 2;
    JS_SetMemoryLimit(rt, (size_t)1024 * 1024 * 1024);
    JS_SetMaxStackSize(rt, 512 * 1024);
    JS_SetModuleLoaderFunc(rt, NULL, load_module, NULL);
    JSContext *ctx = JS_NewContext(rt);
    static struct input in;
    in.first = 1;
    int status = ctx ? run_parser(ctx, &in) : 2;
    if (ctx) JS_FreeContext(ctx);
    JS_FreeRuntime(rt);
    if (status == 2) {
        fputs("{\"error\":{\"name\":\"InputWorkerError\",\"code\":\"INPUT_WORKER_EXIT\","
              "\"message\":\"Invalid input header or unavailable parser module\"}}\n", stdout);
    }
    return status;
}

#ifndef NGB_FILE_IR
int main(int argc, char **argv) {
    if (argc == 2 && !strcmp(argv[1], "--version")) {
        puts("ngb-file-ir/2");
        return 0;
    }
    if (argc == 2 && !strcmp(argv[1], "--licenses")) {
        NgbPrintFileIrLicenses();
        return 0;
    }
    return argc == 1 ? NgbRunFileIr() : 2;
}
#endif
