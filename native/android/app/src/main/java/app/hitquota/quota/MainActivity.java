package app.hitquota.quota;

import android.content.pm.ActivityInfo;
import android.content.res.Configuration;
import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        // Quota's own plugins live in the app rather than in a package, so they are handed over here.
        registerPlugin(QuotaPlugin.class);
        registerPlugin(DualCamPlugin.class);
        super.onCreate(savedInstanceState);
        turns(getResources().getConfiguration());
    }

    // Opening a foldable, shutting it or turning it round arrives here rather than starting the
    // app again (android:configChanges), so nothing typed or filmed is lost.
    @Override
    public void onConfigurationChanged(Configuration now) {
        super.onConfigurationChanged(now);
        turns(now);
    }

    // Upright on a phone's screen, as the manifest says. On one as wide as an open foldable's,
    // or a tablet's, whichever way up it is held.
    private void turns(Configuration c) {
        int want = c.smallestScreenWidthDp >= 600 ? ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED : ActivityInfo.SCREEN_ORIENTATION_PORTRAIT;
        if (getRequestedOrientation() != want) setRequestedOrientation(want);
    }
}
