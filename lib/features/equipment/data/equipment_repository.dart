import 'package:flutter_riverpod/flutter_riverpod.dart';
import '../../../core/network/api_client.dart';

final equipmentRepositoryProvider = Provider<EquipmentRepository>((ref) {
  final client = ref.watch(apiClientProvider);
  return EquipmentRepository(client);
});

/// One piece of equipment (AC, furnace, ...) installed at a service address.
///
/// Mirrors the unit fields returned by `/api/v1/jobs/:jobId/equipment`.
/// `customerId` / `serviceAddressId` are deliberately not modelled: the app
/// never needs them, and the server derives them from the job on create.
class Equipment {
  const Equipment({
    required this.id,
    required this.type,
    required this.make,
    required this.model,
    this.serialNumber,
    this.installDate,
    this.nameplatePhotoKey,
    this.notes,
  });

  final String id;
  final String type;
  final String make;
  final String model;
  final String? serialNumber;

  /// `YYYY-MM-DD` exactly as the API sends it, or null.
  final String? installDate;

  /// Private storage key of the nameplate photo (never a URL).
  final String? nameplatePhotoKey;
  final String? notes;

  /// The install year for display ("2019"), or null when there is no
  /// install date or it is not in the expected `YYYY-MM-DD` shape.
  int? get installYear {
    final date = installDate;
    if (date == null || date.length < 4) return null;
    return int.tryParse(date.substring(0, 4));
  }

  factory Equipment.fromJson(Map<String, dynamic> json) {
    String? textOrNull(String key) {
      final value = (json[key] as String?)?.trim();
      return (value == null || value.isEmpty) ? null : value;
    }

    return Equipment(
      id: json['id'] as String,
      type: json['type'] as String? ?? '',
      make: json['make'] as String? ?? '',
      model: json['model'] as String? ?? '',
      serialNumber: textOrNull('serialNumber'),
      installDate: textOrNull('installDate'),
      nameplatePhotoKey: textOrNull('nameplatePhotoKey'),
      notes: textOrNull('notes'),
    );
  }
}

class EquipmentRepository {
  EquipmentRepository(this._client);

  final ApiClient _client;

  /// Units installed at the job's service address
  /// (`GET /jobs/:jobId/equipment`). The API wraps the list as
  /// `{ items, page, pageSize, total }` and caps it at 100 units.
  Future<List<Equipment>> listForJob(String jobId) async {
    final res = await _client.get('/api/v1/jobs/$jobId/equipment');
    final items = (res as Map<String, dynamic>)['items'] as List<dynamic>;
    return items
        .map((item) => Equipment.fromJson(item as Map<String, dynamic>))
        .toList();
  }

  /// Creates a unit at the job's address (`POST /jobs/:jobId/equipment`).
  ///
  /// The body carries ONLY the fields the job-scoped endpoint accepts.
  /// Customer and address are derived server-side from the job, and the
  /// endpoint rejects them with 422 if sent — so they are not parameters
  /// here at all. [nameplatePhotoKey] must be the storage key of a photo
  /// already confirmed on THIS job (never a URL), else the API answers
  /// 422 `EQUIPMENT_INVALID_PHOTO`.
  Future<Equipment> createForJob(
    String jobId, {
    required String type,
    required String make,
    required String model,
    String? serialNumber,
    String? nameplatePhotoKey,
  }) async {
    String? clean(String? value) {
      final trimmed = value?.trim();
      return (trimmed == null || trimmed.isEmpty) ? null : trimmed;
    }

    final serial = clean(serialNumber);
    final photoKey = clean(nameplatePhotoKey);
    final res = await _client.post(
      '/api/v1/jobs/$jobId/equipment',
      body: {
        'type': type.trim(),
        'make': make.trim(),
        'model': model.trim(),
        'serialNumber': ?serial,
        'nameplatePhotoKey': ?photoKey,
      },
    );
    return Equipment.fromJson(res as Map<String, dynamic>);
  }
}
