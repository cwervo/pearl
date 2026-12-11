// Pearl kernel overlay stub (spikes/chromium-build-probe). Not product code.

#include "gadget/gadget_kernel.h"

#include "base/strings/strcat.h"

namespace gadget {

std::string KernelVersion() {
  return base::StrCat({"pearl-gadget-kernel/", "0"});
}

}  // namespace gadget
