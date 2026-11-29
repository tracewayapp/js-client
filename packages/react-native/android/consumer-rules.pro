# @tracewayapp/react-native: rules applied to apps that minify.

# What ReactNativeViewDescriber looks up by name, because one React Native version or another
# lacks it or keeps it internal. A rule for a class the app's React Native does not have does nothing.

# The text view of React Native 0.80 and later (enablePreparedTextLayout) and the layout it draws.
-keepnames class com.facebook.react.views.text.PreparedLayoutTextView
-keepclassmembers class com.facebook.react.views.text.PreparedLayoutTextView {
    *** getPreparedLayout();
}
-keepclassmembers class com.facebook.react.views.text.PreparedLayout {
    android.text.Layout getLayout();
    float getVerticalOffset();
}

# A corner radius: resolve(float) since React Native 0.79, resolve(float, float) before.
-keepclassmembers class com.facebook.react.uimanager.LengthPercentage {
    *** resolve(float);
    *** resolve(float, float);
}
-keepclassmembers class com.facebook.react.uimanager.style.CornerRadii {
    float getHorizontal();
}
