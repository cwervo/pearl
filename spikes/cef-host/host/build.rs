// libcef.so and its resources are copied next to the binary by cef-dll-sys's build script;
// an $ORIGIN rpath lets the binary find libcef.so there without LD_LIBRARY_PATH.
fn main() {
    println!("cargo::rustc-link-arg-bins=-Wl,-rpath,$ORIGIN");
}
