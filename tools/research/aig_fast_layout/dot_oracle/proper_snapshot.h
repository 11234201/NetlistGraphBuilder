/* Read-only link-wrapper instrumentation; no Graphviz algorithm is changed.
 * Included after oracle.c's JSON helpers. GNU open_memstream is supplied by
 * the separate adapter build, never required by the original v1 adapter. */
#include <stdint.h>

#define PROPER_NODE_LIMIT 300000U
#define PROPER_EDGE_LIMIT 600000U
#define PROPER_JSON_LIMIT (32U * 1024U * 1024U)
typedef struct { uintptr_t address; size_t index; } proper_pointer_index;
static char *proper_json;
static const char *proper_error;
static const char *proper_phase;
static unsigned proper_capture_count;

static int proper_pointer_compare(const void *a, const void *b) {
    const uintptr_t x = ((const proper_pointer_index *)a)->address;
    const uintptr_t y = ((const proper_pointer_index *)b)->address;
    return x < y ? -1 : x > y ? 1 : 0;
}
static long proper_index(const proper_pointer_index *map, size_t count, const void *pointer) {
    const uintptr_t address = (uintptr_t)pointer;
    size_t low = 0, high = count;
    while (low < high) {
        const size_t middle = low + (high - low) / 2;
        if (map[middle].address < address) low = middle + 1; else high = middle;
    }
    return low < count && map[low].address == address ? (long)map[low].index : -1;
}
static const char *proper_edge_id(Agedge_t *edge) {
    const char *id = agget(edge, "id");
    return id && *id ? id : agnameof(edge);
}
static void proper_capture(Agraph_t *graph) {
    Agnode_t **nodes = NULL;
    Agedge_t **edges = NULL, **originals = NULL;
    proper_pointer_index *node_map = NULL, *edge_map = NULL, *original_map = NULL;
    FILE *output = NULL;
    char *buffer = NULL;
    size_t length = 0, node_count = 0, edge_count = 0, original_count = 0;
    if (++proper_capture_count != 1) { proper_error = "Multiple component postprocess captures are unsupported"; return; }
    for (Agnode_t *n = GD_nlist(graph); n; n = ND_next(n)) {
        if (++node_count > PROPER_NODE_LIMIT) { proper_error = "Proper node capture budget exceeded"; goto done; }
        for (int i = 0; i < ND_out(n).size; i++) {
            if (++edge_count > PROPER_EDGE_LIMIT) { proper_error = "Proper edge capture budget exceeded"; goto done; }
        }
    }
    for (Agnode_t *n = agfstnode(graph); n; n = agnxtnode(graph, n))
        for (Agedge_t *e = agfstout(graph, n); e; e = agnxtout(graph, e))
            if (++original_count > PROPER_EDGE_LIMIT) { proper_error = "Original edge capture budget exceeded"; goto done; }
    if (!node_count || GD_minrank(graph) < 0 || GD_maxrank(graph) > (int)PROPER_NODE_LIMIT ||
        GD_minrank(graph) > GD_maxrank(graph) || !GD_rank(graph)) { proper_error = "Missing bounded proper rank data"; goto done; }
    nodes = calloc(node_count, sizeof *nodes); node_map = calloc(node_count, sizeof *node_map);
    edges = calloc(edge_count ? edge_count : 1, sizeof *edges); edge_map = calloc(edge_count ? edge_count : 1, sizeof *edge_map);
    originals = calloc(original_count ? original_count : 1, sizeof *originals); original_map = calloc(original_count ? original_count : 1, sizeof *original_map);
    if (!nodes || !node_map || !edges || !edge_map || !originals || !original_map) { proper_error = "Cannot allocate proper capture"; goto done; }
    size_t ni = 0, ei = 0, oi = 0;
    for (Agnode_t *n = GD_nlist(graph); n; n = ND_next(n)) {
        nodes[ni] = n; node_map[ni] = (proper_pointer_index){ (uintptr_t)n, ni }; ni++;
        for (int i = 0; i < ND_out(n).size; i++) {
            Agedge_t *e = ND_out(n).list[i];
            edges[ei] = e; edge_map[ei] = (proper_pointer_index){ (uintptr_t)e, ei }; ei++;
        }
    }
    for (Agnode_t *n = agfstnode(graph); n; n = agnxtnode(graph, n))
        for (Agedge_t *e = agfstout(graph, n); e; e = agnxtout(graph, e)) {
            originals[oi] = e; original_map[oi] = (proper_pointer_index){ (uintptr_t)e, oi }; oi++;
        }
    qsort(node_map, node_count, sizeof *node_map, proper_pointer_compare);
    qsort(edge_map, edge_count, sizeof *edge_map, proper_pointer_compare);
    qsort(original_map, original_count, sizeof *original_map, proper_pointer_compare);
    output = open_memstream(&buffer, &length);
    if (!output) { proper_error = "Cannot open proper capture buffer"; goto done; }
    fprintf(output, "{\"capturePoint\":\"before-dotneato_postprocess\",\"captureCount\":1,\"positionsValid\":%s,",
        !strcmp(proper_phase, "3") ? "true" : "false");
    fprintf(output, "\"coordinateSystem\":\"untranslated dot coordinates for all proper nodes\",\"minRank\":%d,\"maxRank\":%d,\"nodesep\":%d,\"ranksep\":%d,\"rankdir\":%d,\"clusterCount\":%d,\"hasLabels\":%d,\"nodes\":[",
        GD_minrank(graph), GD_maxrank(graph), GD_nodesep(graph), GD_ranksep(graph), GD_rankdir(graph), GD_n_cluster(graph), GD_has_labels(graph));
    for (size_t i = 0; i < node_count; i++) {
        Agnode_t *n = nodes[i];
        if (!isfinite(ND_lw(n)) || !isfinite(ND_rw(n)) || !isfinite(ND_ht(n)) ||
            (!strcmp(proper_phase, "3") && (!isfinite(ND_coord(n).x) || !isfinite(ND_coord(n).y)))) { proper_error = "Non-finite proper node geometry"; goto done; }
        if (i) fputc(',', output);
        fprintf(output, "{\"index\":%zu,\"nodeType\":%d,\"semanticId\":", i, ND_node_type(n));
        if (ND_node_type(n) == 0) json_string(output, semantic_id(n)); else fputs("null", output);
        fprintf(output, ",\"rank\":%d,\"order\":%d,\"weightClass\":%d,\"leftWidth\":%.17g,\"rightWidth\":%.17g,\"heightPoints\":%.17g",
            ND_rank(n), ND_order(n), ND_weight_class(n), ND_lw(n), ND_rw(n), ND_ht(n));
        if (!strcmp(proper_phase, "3")) fprintf(output, ",\"position\":{\"x\":%.17g,\"y\":%.17g}", ND_coord(n).x, ND_coord(n).y);
        fputc('}', output);
    }
    fputs("],\"ranks\":[", output);
    for (int rank = GD_minrank(graph); rank <= GD_maxrank(graph); rank++) {
        if (rank != GD_minrank(graph)) fputc(',', output);
        fprintf(output, "{\"rank\":%d,\"nodes\":[", rank);
        if (GD_rank(graph)[rank].n < 0 || (size_t)GD_rank(graph)[rank].n > node_count) { proper_error = "Invalid proper rank width"; goto done; }
        for (int j = 0; j < GD_rank(graph)[rank].n; j++) {
            const long index = proper_index(node_map, node_count, GD_rank(graph)[rank].v[j]);
            if (index < 0) { proper_error = "Rank node absent from fast list"; goto done; }
            if (j) fputc(',', output); fprintf(output, "%ld", index);
        }
        fputs("]}", output);
    }
    fputs("],\"edges\":[", output);
    for (size_t i = 0; i < edge_count; i++) {
        Agedge_t *e = edges[i], *origin = e;
        const long tail = proper_index(node_map, node_count, agtail(e)), head = proper_index(node_map, node_count, aghead(e));
        if (tail < 0 || head < 0 || !isfinite(ED_tail_port(e).p.x) || !isfinite(ED_head_port(e).p.x)) { proper_error = "Invalid proper edge endpoint"; goto done; }
        long original = proper_index(original_map, original_count, origin);
        for (unsigned hop = 0; original < 0 && ED_to_orig(origin) && hop < 64; hop++) {
            origin = ED_to_orig(origin); original = proper_index(original_map, original_count, origin);
        }
        if (i) fputc(',', output);
        fprintf(output, "{\"index\":%zu,\"tail\":%ld,\"head\":%ld,\"weight\":%d,\"count\":%d,\"xpenalty\":%d,\"minlen\":%u,\"edgeType\":%d,\"tailPortX\":%.17g,\"headPortX\":%.17g,\"originalEdge\":",
            i, tail, head, ED_weight(e), ED_count(e), ED_xpenalty(e), (unsigned)ED_minlen(e), ED_edge_type(e), ED_tail_port(e).p.x, ED_head_port(e).p.x);
        if (original < 0) fputs("null", output); else fprintf(output, "%ld", original);
        fputc('}', output);
    }
    fputs("],\"originalEdges\":[", output);
    for (size_t i = 0; i < original_count; i++) {
        Agedge_t *e = originals[i], *v = e;
        long first = proper_index(edge_map, edge_count, v);
        for (unsigned hop = 0; first < 0 && ED_to_virt(v) && hop < 64; hop++) {
            v = ED_to_virt(v); first = proper_index(edge_map, edge_count, v);
        }
        if (i) fputc(',', output);
        fprintf(output, "{\"index\":%zu,\"id\":", i); json_string(output, proper_edge_id(e));
        fputs(",\"source\":", output); json_string(output, semantic_id(agtail(e)));
        fputs(",\"target\":", output); json_string(output, semantic_id(aghead(e)));
        fprintf(output, ",\"weight\":%d,\"count\":%d,\"minlen\":%u,\"firstFastEdge\":", ED_weight(e), ED_count(e), (unsigned)ED_minlen(e));
        if (first < 0) fputs("null", output); else fprintf(output, "%ld", first);
        fputc('}', output);
    }
    fputs("],\"scope\":\"Active proper graph only. Aux constraints have already been removed; any auxiliary objective derived from these records is reconstructed, not a captured raw aux graph. Node/edge indexes are local to this snapshot, not cross-phase semantic IDs.\"}", output);
done:
    if (output) {
        if (ferror(output)) proper_error = "Cannot serialize proper capture";
        if (fclose(output) != 0) proper_error = "Cannot close proper capture";
    }
    if (length > PROPER_JSON_LIMIT) proper_error = "Proper JSON capture budget exceeded";
    if (!proper_error) { proper_json = buffer; buffer = NULL; }
    free(buffer); free(nodes); free(edges); free(originals); free(node_map); free(edge_map); free(original_map);
}
extern void __real_dotneato_postprocess(Agraph_t *graph);
void __wrap_dotneato_postprocess(Agraph_t *graph) {
    proper_capture(graph);
    __real_dotneato_postprocess(graph);
}
