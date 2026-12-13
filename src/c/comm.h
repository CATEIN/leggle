#pragma once
#include <pebble.h>

// One step image as received from the phone.
typedef struct {
  int32_t loc;        // packed location (booklet, page, index on page)
  int32_t from;       // location it was requested relative to (or LOC_NONE)
  int8_t dir;         // direction of that request (-1, 0, +1)
  uint8_t purpose;    // PURPOSE_*
  int16_t step;       // printed step number, -1 if none
  uint16_t page;
  uint16_t pages;
  uint8_t booklet;    // 0-based
  char label[20];     // e.g. "Step 63"
  GBitmap *bitmap;
} StepImage;

typedef struct {
  void (*ready)(void);
  void (*set_info)(const char *set, const char *name, const char *year, int pieces,
                   int booklets, int32_t progress_loc, const char *progress_label);
  void (*status)(const char *text, uint8_t purpose);
  void (*progress)(uint32_t got, uint32_t total, uint8_t purpose);
  // Ownership of img (and its bitmap) passes to the handler.
  void (*image)(StepImage *img);
  void (*error)(int code, const char *text, uint8_t purpose, int dir);
} CommHandlers;

void comm_init(void);
void comm_deinit(void);
// Handlers of the window in front; NULL fields are ignored.
void comm_set_handlers(const CommHandlers *handlers);
bool comm_phone_ready(void);

void comm_lookup(const char *set, const char *dictated_text);
void comm_nav(const char *set, int32_t loc, int dir, int booklet, uint8_t purpose);
void comm_goto(const char *set, int step);
void comm_cancel_prefetch(void);
// Aborts an image being received (e.g. the window closed).
void comm_abort_image(void);

void step_image_destroy(StepImage *img);
