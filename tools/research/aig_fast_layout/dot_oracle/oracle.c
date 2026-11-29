/* Research adapter for the unmodified Graphviz 16.1.0 C API and internal records.
 * This file contains no copied Graphviz algorithm implementation. */
#include <errno.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <common/types.h>
#include <gvc/gvc.h>
#include <gvc/gvplugin.h>

extern gvplugin_library_t gvplugin_core_LTX_library;
extern gvplugin_library_t gvplugin_dot_layout_LTX_library;
static char engine_messages[4096];

static int capture_message(char *message) {
    size_t used = strlen(engine_messages);
    if (used + 1 < sizeof engine_messages)
        strncat(engine_messages, message, sizeof engine_messages - used - 1);
    return 0;
}

static void json_string(FILE *stream, const char *value) {
    fputc('"', stream);
    for (const unsigned char *p = (const unsigned char *)(value ? value : ""); *p; p++) {
        if (*p == '"' || *p == '\\') { fputc('\\', stream); fputc(*p, stream); }
        else if (*p < 0x20) fprintf(stream, "\\u%04x", *p);
        else fputc(*p, stream);
    }
    fputc('"', stream);
}

static int failure(const char *code, const char *message, const char *input, int system_error) {
    fputs("{\"level\":\"error\",\"operation\":\"aig-dot-native-oracle\",\"code\":", stderr);
    json_string(stderr, code); fputs(",\"fileName\":", stderr); json_string(stderr, input);
    fputs(",\"error\":{\"message\":", stderr); json_string(stderr, message);
    fprintf(stderr, ",\"errno\":%d,\"systemMessage\":", system_error);
    json_string(stderr, system_error ? strerror(system_error) : "");
    fputs(",\"engineMessages\":", stderr); json_string(stderr, engine_messages);
    fputs("},\"location\":\"dot_oracle/oracle.c\"}\n", stderr);
    return 1;
}

static const char *semantic_id(Agnode_t *node) {
    const char *id = agget(node, "id");
    return id && *id ? id : agnameof(node);
}

static void node_fields(Agnode_t *node, int placement_valid) {
    fprintf(stdout, ",\"rank\":%d,\"order\":%d", ND_rank(node), ND_order(node));
    if (placement_valid) fprintf(stdout,
        ",\"position\":{\"x\":%.17g,\"y\":%.17g},\"widthInches\":%.17g,\"heightInches\":%.17g",
        ND_coord(node).x, ND_coord(node).y, ND_width(node), ND_height(node));
}

#ifdef AIG_ORACLE_PROPER
#include "proper_snapshot.h"
#endif

int main(int argc, char **argv) {
    const char *input = argc > 1 ? argv[1] : "";
    const char *phase = argc > 2 ? argv[2] : "full";
    if (argc < 2 || argc > 3 || (strcmp(phase, "full") && strcmp(phase, "1") && strcmp(phase, "2") && strcmp(phase, "3")))
        return failure("AIG_DOT_NATIVE_USAGE", "Usage: dot_phase_oracle INPUT.dot [1|2|3|full]", input, 0);
#ifdef AIG_ORACLE_PROPER
    if (strcmp(phase, "2") && strcmp(phase, "3")) return failure("AIG_DOT_PROPER_PHASE", "Proper capture supports phase 2 or 3 only", input, 0);
    proper_phase = phase;
#endif
    FILE *stream = fopen(input, "rb");
    if (!stream) return failure("AIG_DOT_NATIVE_INPUT", "Cannot open DOT input", input, errno);
    agseterrf(capture_message);
    Agraph_t *graph = agread(stream, NULL);
    fclose(stream);
    if (!graph) return failure("AIG_DOT_NATIVE_PARSE", "Cannot parse DOT input", input, 0);
    if (strcmp(phase, "full")) agsafeset(graph, "phase", (char *)phase, "");
    lt_symlist_t builtins[] = {
        { "gvplugin_core_LTX_library", &gvplugin_core_LTX_library },
        { "gvplugin_dot_layout_LTX_library", &gvplugin_dot_layout_LTX_library },
        { NULL, NULL }
    };
    GVC_t *context = gvContextPlugins(builtins, 0);
    if (!context || strcmp(gvcVersion(context), "16.1.0")) {
        agclose(graph);
        if (context) gvFreeContext(context);
        return failure("AIG_DOT_NATIVE_VERSION", "Expected Graphviz 16.1.0", input, 0);
    }
    if (gvLayout(context, graph, "dot") != 0) {
        agclose(graph); gvFreeContext(context);
        return failure("AIG_DOT_NATIVE_LAYOUT", "Native dot layout failed", input, 0);
    }
#ifdef AIG_ORACLE_PROPER
    if (proper_capture_count != 1 || proper_error || !proper_json) {
        gvFreeLayout(context, graph); agclose(graph); gvFreeContext(context); free(proper_json);
        return failure("AIG_DOT_PROPER_CAPTURE", proper_error ? proper_error : "Link wrapper did not capture the proper graph", input, 0);
    }
#endif
    const int placement_valid = !strcmp(phase, "3") || !strcmp(phase, "full");
    for (Agnode_t *n = agfstnode(graph); n; n = agnxtnode(graph, n)) {
        if (placement_valid && (!isfinite(ND_coord(n).x) || !isfinite(ND_coord(n).y))) {
            gvFreeLayout(context, graph); agclose(graph); gvFreeContext(context);
            return failure("AIG_DOT_NATIVE_GEOMETRY", "Non-finite native node position", input, 0);
        }
    }
#ifdef AIG_ORACLE_PROPER
    fputs("{\"schema\":\"aig-dot-native-oracle.v2\",\"graphvizVersion\":\"16.1.0\",\"oraclePhase\":", stdout);
#else
    fputs("{\"schema\":\"aig-dot-native-oracle.v1\",\"graphvizVersion\":\"16.1.0\",\"oraclePhase\":", stdout);
#endif
    json_string(stdout, phase); fputs(",\"fileName\":", stdout); json_string(stdout, input);
    fprintf(stdout, ",\"positionsValid\":%s,\"coordinateSystem\":\"Graphviz points, y upward\",\"nodes\":[", placement_valid ? "true" : "false");
    int comma = 0;
    for (Agnode_t *n = agfstnode(graph); n; n = agnxtnode(graph, n)) {
        if (comma++) fputc(',', stdout);
        fputs("{\"id\":", stdout); json_string(stdout, semantic_id(n));
        node_fields(n, placement_valid); fputc('}', stdout);
    }
    fputs("],\"fastNodes\":[", stdout); comma = 0;
    for (Agnode_t *n = GD_nlist(graph); n; n = ND_next(n)) {
        if (comma++) fputc(',', stdout);
        fprintf(stdout, "{\"index\":%d,\"nodeType\":%d,\"semanticId\":", comma - 1, ND_node_type(n));
        if (ND_node_type(n) == 0) json_string(stdout, semantic_id(n)); else fputs("null", stdout);
        node_fields(n, placement_valid); fputc('}', stdout);
    }
    fputc(']', stdout);
#ifdef AIG_ORACLE_PROPER
    fputs(",\"properGraph\":", stdout); fputs(proper_json, stdout);
    fputs(",\"fastNodesCoordinateScope\":\"Legacy post-layout list: real nodes are postprocessed while virtual nodes may remain in the untranslated frame. Use properGraph for mixed-node objectives.\"", stdout);
    free(proper_json);
#endif
    fputs(",\"engineMessages\":", stdout); json_string(stdout, engine_messages);
    fputs(",\"scope\":\"Native diagnostic only; compare real nodes to the production WASM oracle before inferring equivalence. Phase 1 order is not meaningful.\"}\n", stdout);
    int output_error = ferror(stdout);
    gvFreeLayout(context, graph); agclose(graph); gvFreeContext(context);
    return output_error ? failure("AIG_DOT_NATIVE_OUTPUT", "Cannot write oracle JSON", input, errno) : 0;
}
