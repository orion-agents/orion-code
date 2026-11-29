import AppKit
for arg in CommandLine.arguments.dropFirst() {
  guard let img = NSImage(contentsOfFile: arg) else { continue }
  let size = img.size
  let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(size.width),
    pixelsHigh: Int(size.height), bitsPerSample: 8, samplesPerPixel: 4,
    hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB,
    bytesPerRow: 0, bitsPerPixel: 0)!
  rep.size = size
  NSGraphicsContext.saveGraphicsState()
  NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
  img.draw(in: NSRect(origin: .zero, size: size))
  NSGraphicsContext.restoreGraphicsState()
  guard let data = rep.representation(using: .png, properties: [:]) else { continue }
  try data.write(to: URL(fileURLWithPath: arg))
}
print("normalized")
