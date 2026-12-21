// 코단스 안드로이드판 — 비밀값(깃허브 토큰) 잠금: 안드로이드 키 저장소의 꺼낼 수 없는 AES-GCM 열쇠로 잠가 앱 설정(SharedPreferences)에 암호문만 둔다 (2026-12-10)
package kr.hansbridge.codhans

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

object Secrets {
  private const val STORE = "AndroidKeyStore"
  private const val ALIAS = "codhans-secrets"
  private const val PREFS = "codhans-secrets"
  private const val CIPHER = "AES/GCM/NoPadding"
  private const val IV_BYTES = 12

  private fun key(): SecretKey {
    val store = KeyStore.getInstance(STORE).apply { load(null) }
    (store.getEntry(ALIAS, null) as? KeyStore.SecretKeyEntry)?.let { return it.secretKey }
    val spec = KeyGenParameterSpec.Builder(
      ALIAS,
      KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
    )
      .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
      .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
      .setKeySize(256)
      .build()
    return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, STORE)
      .apply { init(spec) }
      .generateKey()
  }

  private fun prefs(context: Context) = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

  fun save(context: Context, name: String, value: String) {
    val cipher = Cipher.getInstance(CIPHER).apply { init(Cipher.ENCRYPT_MODE, key()) }
    val sealed = cipher.iv + cipher.doFinal(value.toByteArray(Charsets.UTF_8))
    prefs(context).edit().putString(name, Base64.encodeToString(sealed, Base64.NO_WRAP)).apply()
  }

  /** 없거나 풀 수 없으면(백업으로 옮겨 와 열쇠가 없는 경우 등) null — 그 암호문은 지운다 */
  fun load(context: Context, name: String): String? {
    val saved = prefs(context).getString(name, null) ?: return null
    return runCatching {
      val bytes = Base64.decode(saved, Base64.NO_WRAP)
      val cipher = Cipher.getInstance(CIPHER)
      cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, bytes, 0, IV_BYTES))
      String(cipher.doFinal(bytes, IV_BYTES, bytes.size - IV_BYTES), Charsets.UTF_8)
    }.getOrElse {
      delete(context, name)
      null
    }
  }

  fun delete(context: Context, name: String) {
    prefs(context).edit().remove(name).apply()
  }
}
