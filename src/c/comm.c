// AppMessage link to PebbleKit JS: request queue and chunked image reception.
//
// Images arrive as a CMD_IMG_BEGIN header followed by CMD_IMG_DATA chunks of
// PackBits-compressed rows. The decoder runs as chunks arrive and writes
// straight into the GBitmap, so no compressed copy is ever held in memory.
#include "comm.h"
#include "protocol.h"
#include "cache.h"

#define TRANSFER_TIMEOUT_MS 20000
#define QUEUE_LEN 4
#define MAX_RETRIES 3

typedef struct {
  uint8_t cmd;
  char set[12];
  char text[64];
  int32_t loc;
  int8_t dir;
  int8_t booklet;
  uint8_t purpose;
  int32_t step;
} Request;

static CommHandlers s_handlers;
static bool s_ready;
static Request s_queue[QUEUE_LEN];
static int s_queue_len;
static bool s_sending;
static int s_retries;
static uint32_t s_inbox_size;

// ------------------------------------------------------------------ receive

static struct {
  bool active;
  int32_t xfer;
  uint32_t total, got;
  uint16_t w, h, stride_in, bpr;
  uint8_t *data;
  uint32_t row, col;
  uint8_t pb_mode, pb_count;
  StepImage *img;
  AppTimer *timer;
} rx;

void step_image_destroy(StepImage *img) {
  if (!img) {
    return;
  }
  if (img->bitmap) {
    gbitmap_destroy(img->bitmap);
  }
  free(img);
}

static void rx_reset(void) {
  if (rx.timer) {
    app_timer_cancel(rx.timer);
  }
  if (rx.img) {
    step_image_destroy(rx.img);
  }
  memset(&rx, 0, sizeof(rx));
}

void comm_abort_image(void) {
  rx_reset();
}

static void rx_timeout(void *ctx) {
  rx.timer = NULL;
  uint8_t purpose = rx.img ? rx.img->purpose : PURPOSE_SHOW;
  int dir = rx.img ? rx.img->dir : 0;
  rx_reset();
  if (s_handlers.error) {
    s_handlers.error(ERR_TIMEOUT, "Transfer stalled", purpose, dir);
  }
}

static inline void rx_put(uint8_t b) {
  if (rx.row >= rx.h) {
    return;
  }
  rx.data[rx.row * rx.bpr + rx.col] = b;
  if (++rx.col >= rx.stride_in) {
    rx.col = 0;
    rx.row++;
  }
}

static void rx_feed(const uint8_t *p, uint16_t n) {
  for (uint16_t i = 0; i < n; i++) {
    uint8_t b = p[i];
    switch (rx.pb_mode) {
      case 0:  // header byte
        if (b < 128) {
          rx.pb_count = b + 1;
          rx.pb_mode = 1;
        } else if (b > 128) {
          rx.pb_count = 257 - b;
          rx.pb_mode = 2;
        }
        break;
      case 1:  // literal bytes
        rx_put(b);
        if (--rx.pb_count == 0) {
          rx.pb_mode = 0;
        }
        break;
      default:  // repeated byte
        while (rx.pb_count) {
          rx_put(b);
          rx.pb_count--;
        }
        rx.pb_mode = 0;
        break;
    }
  }
}

static int32_t tuple_int(DictionaryIterator *it, uint32_t key, int32_t dflt) {
  Tuple *t = dict_find(it, key);
  if (!t) {
    return dflt;
  }
  switch (t->length) {
    case 1: return t->type == TUPLE_INT ? t->value->int8 : t->value->uint8;
    case 2: return t->type == TUPLE_INT ? t->value->int16 : t->value->uint16;
    default: return t->type == TUPLE_INT ? t->value->int32 : (int32_t)t->value->uint32;
  }
}

static const char *tuple_str(DictionaryIterator *it, uint32_t key) {
  Tuple *t = dict_find(it, key);
  return (t && t->type == TUPLE_CSTRING) ? t->value->cstring : "";
}

static GBitmap *create_bitmap(DictionaryIterator *it, int w, int h, int fmt) {
#ifdef PBL_COLOR
  if (fmt == FMT_4BIT) {
    Tuple *pal = dict_find(it, MESSAGE_KEY_PALETTE);
    const uint8_t *pal_bytes = pal ? (const uint8_t *)pal->value : NULL;
    GColor *palette = malloc(16 * sizeof(GColor));
    if (!palette) {
      return NULL;
    }
    for (int i = 0; i < 16; i++) {
      palette[i].argb = (pal_bytes && pal->length > i) ? pal_bytes[i] : 0xFF;
    }
    GBitmap *bmp = gbitmap_create_blank_with_palette(GSize(w, h), GBitmapFormat4BitPalette, palette, true);
    if (!bmp) {
      free(palette);
    }
    return bmp;
  }
#endif
  return gbitmap_create_blank(GSize(w, h), GBitmapFormat1Bit);
}

static void handle_img_begin(DictionaryIterator *it) {
  if (rx.active && rx.img) {
    // An unfinished transfer is replaced: tell the UI it will not complete.
    uint8_t purpose = rx.img->purpose;
    int dir = rx.img->dir;
    rx_reset();
    if (s_handlers.error) {
      s_handlers.error(purpose == PURPOSE_PREFETCH ? ERR_CANCELLED : ERR_OTHER, "Transfer interrupted", purpose, dir);
    }
  }
  rx_reset();
  StepImage *img = calloc(1, sizeof(StepImage));
  if (!img) {
    if (s_handlers.error) {
      s_handlers.error(ERR_MEMORY, "Out of memory", tuple_int(it, MESSAGE_KEY_PURPOSE, PURPOSE_SHOW),
                       tuple_int(it, MESSAGE_KEY_DIR, 0));
    }
    return;
  }
  img->loc = tuple_int(it, MESSAGE_KEY_LOC, LOC_NONE);
  img->from = tuple_int(it, MESSAGE_KEY_FROM, LOC_NONE);
  img->dir = tuple_int(it, MESSAGE_KEY_DIR, 0);
  img->purpose = tuple_int(it, MESSAGE_KEY_PURPOSE, PURPOSE_SHOW);
  img->step = tuple_int(it, MESSAGE_KEY_STEP, -1);
  img->page = tuple_int(it, MESSAGE_KEY_PAGE, 0);
  img->pages = tuple_int(it, MESSAGE_KEY_PAGES, 0);
  img->booklet = tuple_int(it, MESSAGE_KEY_BOOKLET, 0);
  strncpy(img->label, tuple_str(it, MESSAGE_KEY_LABEL), sizeof(img->label) - 1);

  int w = tuple_int(it, MESSAGE_KEY_W, 0);
  int h = tuple_int(it, MESSAGE_KEY_H, 0);
  int fmt = tuple_int(it, MESSAGE_KEY_FMT, FMT_1BIT);
  uint32_t total = tuple_int(it, MESSAGE_KEY_TOTAL, 0);
  int stride_in = fmt == FMT_4BIT ? (w + 1) / 2 : (w + 7) / 8;
  if (w <= 0 || h <= 0 || total == 0) {
    uint8_t purpose = img->purpose;
    int dir = img->dir;
    free(img);
    if (s_handlers.error) {
      s_handlers.error(ERR_OTHER, "Bad image from phone", purpose, dir);
    }
    return;
  }

  // Make room: the cache gives up its least recently used images.
  size_t row_bytes = fmt == FMT_4BIT ? (size_t)(w + 1) / 2 : (size_t)(w + 31) / 32 * 4;
  size_t need = row_bytes * h + 512;
  cache_make_room(need);

  // Free bytes are not enough: after many steps of different sizes the heap
  // is fragmented, so keep evicting old steps until one block fits.
  GBitmap *bmp;
  while (!(bmp = create_bitmap(it, w, h, fmt)) && cache_evict_one()) {
  }
  if (!bmp) {
    APP_LOG(APP_LOG_LEVEL_WARNING, "no memory for %dx%d image (%d B free)", w, h, (int)heap_bytes_free());
    uint8_t purpose = img->purpose;
    int dir = img->dir;
    free(img);
    if (s_handlers.error) {
      s_handlers.error(ERR_MEMORY, "Out of memory", purpose, dir);
    }
    return;
  }
  img->bitmap = bmp;
  rx.active = true;
  rx.xfer = tuple_int(it, MESSAGE_KEY_XFER, 0);
  rx.total = total;
  rx.w = w;
  rx.h = h;
  rx.stride_in = stride_in;
  rx.bpr = gbitmap_get_bytes_per_row(bmp);
  rx.data = gbitmap_get_data(bmp);
  rx.img = img;
  rx.timer = app_timer_register(TRANSFER_TIMEOUT_MS, rx_timeout, NULL);
  if (s_handlers.progress) {
    s_handlers.progress(0, total, img->purpose);
  }
}

static void handle_img_data(DictionaryIterator *it) {
  if (!rx.active || tuple_int(it, MESSAGE_KEY_XFER, -1) != rx.xfer) {
    return;  // stale chunk of an aborted transfer
  }
  Tuple *data = dict_find(it, MESSAGE_KEY_DATA);
  uint32_t offset = tuple_int(it, MESSAGE_KEY_OFFSET, 0);
  if (!data || offset != rx.got) {
    uint8_t purpose = rx.img->purpose;
    int dir = rx.img->dir;
    rx_reset();
    if (s_handlers.error) {
      s_handlers.error(ERR_OTHER, "Transfer out of order", purpose, dir);
    }
    return;
  }
  rx_feed(data->value->data, data->length);
  rx.got += data->length;
  app_timer_reschedule(rx.timer, TRANSFER_TIMEOUT_MS);
  if (s_handlers.progress) {
    s_handlers.progress(rx.got, rx.total, rx.img->purpose);
  }
  if (rx.got >= rx.total) {
    StepImage *img = rx.img;
    rx.img = NULL;
    rx_reset();
    if (s_handlers.image) {
      s_handlers.image(img);
    } else {
      cache_put(img);
    }
  }
}

static void send_next(void);

static void send_hello(void) {
  DictionaryIterator *it;
  if (app_message_outbox_begin(&it) != APP_MSG_OK) {
    return;
  }
  Window *top = window_stack_get_top_window();
  GRect b = top ? layer_get_bounds(window_get_root_layer(top)) : GRect(0, 0, 144, 168);
  dict_write_int32(it, MESSAGE_KEY_CMD, CMD_HELLO);
  dict_write_int32(it, MESSAGE_KEY_INBOX, s_inbox_size);
  dict_write_int32(it, MESSAGE_KEY_W, b.size.w);
  dict_write_int32(it, MESSAGE_KEY_H, b.size.h);
  dict_write_int32(it, MESSAGE_KEY_COLOR, PBL_IF_COLOR_ELSE(1, 0));
  dict_write_int32(it, MESSAGE_KEY_ROUND, PBL_IF_ROUND_ELSE(1, 0));
  s_sending = app_message_outbox_send() == APP_MSG_OK;
}

static void inbox_received(DictionaryIterator *it, void *ctx) {
  int cmd = tuple_int(it, MESSAGE_KEY_CMD, 0);
  switch (cmd) {
    case CMD_READY:
      s_ready = true;
      send_hello();
      if (s_handlers.ready) {
        s_handlers.ready();
      }
      break;
    case CMD_SET_INFO:
      if (s_handlers.set_info) {
        s_handlers.set_info(tuple_str(it, MESSAGE_KEY_SET), tuple_str(it, MESSAGE_KEY_NAME),
                            tuple_str(it, MESSAGE_KEY_YEAR), tuple_int(it, MESSAGE_KEY_PIECES, 0),
                            tuple_int(it, MESSAGE_KEY_COUNT, 0), tuple_int(it, MESSAGE_KEY_LOC, LOC_NONE),
                            tuple_str(it, MESSAGE_KEY_LABEL));
      }
      break;
    case CMD_STATUS:
      if (s_handlers.status) {
        s_handlers.status(tuple_str(it, MESSAGE_KEY_TEXT), tuple_int(it, MESSAGE_KEY_PURPOSE, 0));
      }
      break;
    case CMD_IMG_BEGIN:
      handle_img_begin(it);
      break;
    case CMD_IMG_DATA:
      handle_img_data(it);
      break;
    case CMD_ERROR:
      if (tuple_int(it, MESSAGE_KEY_ERR, 0) == ERR_CANCELLED && rx.active && rx.img &&
          rx.img->purpose == PURPOSE_PREFETCH) {
        rx_reset();  // its remaining chunks will not come
      }
      if (s_handlers.error) {
        s_handlers.error(tuple_int(it, MESSAGE_KEY_ERR, ERR_OTHER), tuple_str(it, MESSAGE_KEY_TEXT),
                         tuple_int(it, MESSAGE_KEY_PURPOSE, 0), tuple_int(it, MESSAGE_KEY_DIR, 0));
      }
      break;
  }
}

// --------------------------------------------------------------------- send

// The largest block malloc can give right now, after the cache has given up
// everything but the shown step (a zoom pushes those out anyway).
static size_t largest_block(void) {
  while (cache_evict_one()) {
  }
  size_t lo = 0, hi = heap_bytes_free();
  while (hi - lo > 256) {
    size_t mid = (lo + hi) / 2;
    void *p = malloc(mid);
    if (p) {
      free(p);
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return lo;
}

static void send_next(void) {
  if (s_sending || !s_ready || s_queue_len == 0) {
    return;
  }
  Request *r = &s_queue[0];
  DictionaryIterator *it;
  if (app_message_outbox_begin(&it) != APP_MSG_OK) {
    return;
  }
  dict_write_int32(it, MESSAGE_KEY_CMD, r->cmd);
  if (r->set[0]) {
    dict_write_cstring(it, MESSAGE_KEY_SET, r->set);
  }
  switch (r->cmd) {
    case CMD_LOOKUP:
      if (r->text[0]) {
        dict_write_cstring(it, MESSAGE_KEY_TEXT, r->text);
      }
      break;
    case CMD_NAV:
      dict_write_int32(it, MESSAGE_KEY_LOC, r->loc);
      dict_write_int32(it, MESSAGE_KEY_DIR, r->dir);
      dict_write_int32(it, MESSAGE_KEY_BOOKLET, r->booklet);
      dict_write_int32(it, MESSAGE_KEY_PURPOSE, r->purpose);
      if (r->purpose == PURPOSE_ZOOM) {
        // The biggest image we can hold (zoom images are not cached). Free
        // memory is split into gaps, so measure the largest single block.
        int32_t free_bytes = (int32_t)largest_block() - 2048;
        dict_write_int32(it, MESSAGE_KEY_MAXB, free_bytes > 2000 ? free_bytes : 2000);
      }
      break;
    case CMD_GOTO:
      dict_write_int32(it, MESSAGE_KEY_STEP, r->step);
      break;
  }
  if (app_message_outbox_send() == APP_MSG_OK) {
    s_sending = true;
  }
}

static void pop_request(void) {
  if (s_queue_len > 0) {
    memmove(&s_queue[0], &s_queue[1], sizeof(Request) * (s_queue_len - 1));
    s_queue_len--;
  }
  s_retries = 0;
}

static void outbox_sent(DictionaryIterator *it, void *ctx) {
  s_sending = false;
  if (tuple_int(it, MESSAGE_KEY_CMD, 0) != CMD_HELLO) {
    pop_request();
  }
  send_next();
}

static void retry_timer(void *ctx) {
  send_next();
}

static void outbox_failed(DictionaryIterator *it, AppMessageResult reason, void *ctx) {
  s_sending = false;
  if (tuple_int(it, MESSAGE_KEY_CMD, 0) == CMD_HELLO) {
    app_timer_register(500, (AppTimerCallback)send_hello, NULL);
    return;
  }
  if (++s_retries > MAX_RETRIES) {
    uint8_t purpose = s_queue_len ? s_queue[0].purpose : PURPOSE_SHOW;
    int dir = s_queue_len ? s_queue[0].dir : 0;
    pop_request();
    if (s_handlers.error) {
      s_handlers.error(ERR_NETWORK, "Phone not reachable", purpose, dir);
    }
  }
  app_timer_register(300 * (s_retries + 1), retry_timer, NULL);
}

static void enqueue(const Request *r) {
  // A newer request of the same kind replaces a queued one (not yet sent).
  int start = s_sending ? 1 : 0;
  for (int i = start; i < s_queue_len; i++) {
    if (s_queue[i].cmd == r->cmd && s_queue[i].purpose == r->purpose) {
      s_queue[i] = *r;
      send_next();
      return;
    }
  }
  if (s_queue_len == QUEUE_LEN) {
    memmove(&s_queue[start], &s_queue[start + 1], sizeof(Request) * (QUEUE_LEN - start - 1));
    s_queue_len--;
  }
  s_queue[s_queue_len++] = *r;
  send_next();
}

void comm_lookup(const char *set, const char *text) {
  Request r = {.cmd = CMD_LOOKUP, .purpose = PURPOSE_LOOKUP};
  if (set) {
    strncpy(r.set, set, sizeof(r.set) - 1);
  }
  if (text) {
    strncpy(r.text, text, sizeof(r.text) - 1);
  }
  enqueue(&r);
}

void comm_nav(const char *set, int32_t loc, int dir, int booklet, uint8_t purpose) {
  Request r = {.cmd = CMD_NAV, .loc = loc, .dir = dir, .booklet = booklet, .purpose = purpose};
  strncpy(r.set, set, sizeof(r.set) - 1);
  enqueue(&r);
}

void comm_goto(const char *set, int step) {
  Request r = {.cmd = CMD_GOTO, .step = step, .purpose = PURPOSE_SHOW};
  strncpy(r.set, set, sizeof(r.set) - 1);
  enqueue(&r);
}

void comm_cancel_prefetch(void) {
  Request r = {.cmd = CMD_CANCEL, .purpose = PURPOSE_PREFETCH};
  enqueue(&r);
}

void comm_set_handlers(const CommHandlers *handlers) {
  if (handlers) {
    s_handlers = *handlers;
  } else {
    memset(&s_handlers, 0, sizeof(s_handlers));
  }
}

bool comm_phone_ready(void) {
  return s_ready;
}

void comm_init(void) {
  app_message_register_inbox_received(inbox_received);
  app_message_register_outbox_sent(outbox_sent);
  app_message_register_outbox_failed(outbox_failed);
  // Bigger inbox = bigger image chunks = fewer Bluetooth round trips.
  uint32_t inbox = app_message_inbox_size_maximum();
  uint32_t cap = PBL_IF_COLOR_ELSE(8192, 4096);
  s_inbox_size = inbox < cap ? inbox : cap;
  app_message_open(s_inbox_size, 256);
}

void comm_deinit(void) {
  rx_reset();
  app_message_deregister_callbacks();
}
