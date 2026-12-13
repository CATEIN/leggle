// Leggle: official LEGO building instructions, one step at a time.
//
// The watch only displays ready-made step images. Everything else (finding a
// set, downloading the instruction PDF, finding and cropping steps, scaling
// and dithering) happens in PebbleKit JS on the phone: see src/pkjs/.
#include <pebble.h>
#include "comm.h"
#include "cache.h"
#include "recents.h"
#include "ui.h"

static void init(void) {
  recents_load();
  cache_init();
  comm_init();
  ui_home_push();
}

static void deinit(void) {
  cache_clear();
  comm_deinit();
}

int main(void) {
  init();
  app_event_loop();
  deinit();
}
