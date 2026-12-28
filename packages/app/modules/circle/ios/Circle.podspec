Pod::Spec.new do |s|
  s.name = 'Circle'
  s.version = '0.1.0'
  s.summary = 'How the devices of an account share secrets'
  s.author = 'Thinkite'
  s.homepage = 'https://thinkite.dev'
  s.license = 'MIT'
  s.platforms = { :ios => '16.4' }
  s.source = { git: '' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files = '*.{h,swift}'
  s.public_header_files = 'circle.h'
  s.vendored_frameworks = 'CircleRust.xcframework'
end
