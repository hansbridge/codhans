# Add project specific ProGuard rules here.
# You can control the set of applied configuration files using the
# proguardFiles setting in build.gradle.
#
# For more details, see
#   http://developer.android.com/guide/developing/tools/proguard.html

# If your project uses WebView with JS, uncomment the following
# and specify the fully qualified class name to the JavaScript interface
# class:
#-keepclassmembers class fqcn.of.javascript.interface.for.webview {
#   public *;
#}

# Uncomment this to preserve the line number information for
# debugging stack traces.
#-keepattributes SourceFile,LineNumberTable

# If you keep the line number information, uncomment this to
# hide the original source file name.
#-renamesourcefileattribute SourceFile

# 인쇄용 PDF 만들기: 화면 엔진의 콜백 생성자는 android.print 묶음 안에서만 부를 수 있어 자리를 옮기지 않는다
-keep class android.print.PdfWriter { *; }
-keep class android.print.PdfWriter$* { *; }

# 글자 인식: ML Kit은 부품을 이름으로 찾아 빈 생성자로 만든다. 줄이기 단계가 생성자를 지우면 최종 빌드에서만 인식이 안 된다
-keep class * implements com.google.firebase.components.ComponentRegistrar {
  <init>();
}
