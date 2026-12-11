// Pearl kernel overlay stub (spikes/chromium-build-probe). Not product code.

#include <stdio.h>

#include "gadget/gadget_kernel.h"

int main() {
  printf("%s\n", gadget::KernelVersion().c_str());
  return 0;
}
