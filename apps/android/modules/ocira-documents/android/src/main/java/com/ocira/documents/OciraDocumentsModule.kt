package com.ocira.documents

import android.content.ContentResolver
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Process
import android.provider.DocumentsContract
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runInterruptible

class OciraDocumentsModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("OciraDocuments")

    // Called only for selections from ACTION_OPEN_DOCUMENT. No storage
    // permission, persistent URI permission, storage path, or writable mode.
    AsyncFunction("preview") Coroutine { source: String, text: Boolean ->
      val context = appContext.reactContext ?: throw CodedException("No app context")
      val uri = Uri.parse(source)
      if (uri.scheme != ContentResolver.SCHEME_CONTENT ||
        !DocumentsContract.isDocumentUri(context, uri) ||
        context.checkUriPermission(uri, Process.myPid(), Process.myUid(), Intent.FLAG_GRANT_READ_URI_PERMISSION)
          != PackageManager.PERMISSION_GRANTED) {
        throw CodedException("ERR_DOCUMENT_ACCESS", "No document grant", null)
      }
      runInterruptible(Dispatchers.IO) {
        try {
          val stream = context.contentResolver.openInputStream(uri) ?: throw CodedException("Cannot open document")
          val result = readPreview(stream, text)
          mapOf("size" to result.size, "text" to result.text)
        } catch (e: DocumentTooLarge) {
          throw CodedException("ERR_DOCUMENT_TOO_LARGE", "Document exceeds 10 MiB", e)
        }
      }
    }
  }
}
