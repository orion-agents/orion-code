import AppKit
import CoreGraphics
import Foundation

// v0.4.0 — build a macOS .icns source from the official pixel-archer asset.
// Source has a pure-white background and black outlined pixel art: a strict
// near-white -> alpha=0 pass is safe (no anti-aliased edges to damage).
let src = CommandLine.arguments[1]
let outDir = CommandLine.arguments[2]
guard let srcImage = NSImage(contentsOfFile: src),
      let tiff = srcImage.tiffRepresentation,
      let bitmap = NSBitmapImageRep(data: tiff) else {
  fatalError("cannot load source")
}
let w = bitmap.pixelsWide, h = bitmap.pixelsHigh
let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8,
                    bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
                    bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
ctx.draw(bitmap.cgImage!, in: CGRect(x: 0, y: 0, width: w, height: h))
guard let data = ctx.data else { fatalError("no ctx data") }
let buf = data.assumingMemoryBound(to: UInt8.self)
for i in 0..<(w*h) {
  let o = i*4
  let r = Int(buf[o]), g = Int(buf[o+1]), b = Int(buf[o+2])
  if r > 244 && g > 244 && b > 244 { buf[o+3] = 0 }
}
guard let fullClean = ctx.makeImage() else { fatalError("no cleaned image") }
// The source asset has a thin decorative baseline near the bottom edge; crop
// the bottom 6% so it does not render as a stray line in the rounded icon.
let cropH = Int(CGFloat(h) * 0.94)
let cropCtx = CGContext(data: nil, width: w, height: cropH, bitsPerComponent: 8,
                        bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
                        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
cropCtx.draw(fullClean, in: CGRect(x: 0, y: 0, width: w, height: cropH))
guard let cleaned = cropCtx.makeImage() else { fatalError("no cleaned image") }

func render(_ size: Int) -> NSImage {
  let s = CGFloat(size)
  let out = NSImage(size: NSSize(width: s, height: s))
  out.lockFocus()
  let rect = NSRect(x: 0, y: 0, width: s, height: s)
  let path = NSBezierPath(roundedRect: rect.insetBy(dx: s/24, dy: s/24),
                          xRadius: s/5.5, yRadius: s/5.5)
  NSColor(calibratedRed: 0.082, green: 0.098, blue: 0.106, alpha: 1).setFill() // #15191b
  path.fill()
  let pad = s * 0.13
  NSGraphicsContext.current?.imageInterpolation = .high
  NSImage(cgImage: cleaned, size: NSSize(width: s, height: s))
    .draw(in: rect.insetBy(dx: pad, dy: pad))
  out.unlockFocus()
  return out
}

let sizes = [16, 32, 64, 128, 256, 512, 1024]
for s in sizes {
  let img = render(s)
  guard let tiff = img.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
        let png = rep.representation(using: .png, properties: [:]) else { fatalError("png \(s)") }
  let name = s == 16 ? "icon_16x16.png" : s == 32 ? "icon_32x32.png" : "icon_\(s)x\(s).png"
  try png.write(to: URL(fileURLWithPath: "\(outDir)/\(name)"))
  if s == 32 || s == 256 || s == 512 {
    let two = "\(outDir)/\(name == "icon_32x32.png" ? "icon_32x32@2x.png" : name == "icon_256x256.png" ? "icon_256x256@2x.png" : "icon_512x512@2x.png")"
    try png.write(to: URL(fileURLWithPath: two))
  }
}
print("iconset written to \(outDir)")
