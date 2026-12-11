// Pearl kernel overlay stub (spikes/chromium-build-probe). Not product code.

#ifndef GADGET_GADGET_KERNEL_H_
#define GADGET_GADGET_KERNEL_H_

#include <string>

namespace gadget {

// Stand-in for the kernel entry point: returns a version string built with //base.
std::string KernelVersion();

}  // namespace gadget

#endif  // GADGET_GADGET_KERNEL_H_
