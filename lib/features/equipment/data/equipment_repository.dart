import 'package:flutter_riverpod/flutter_riverpod.dart';
import '../../../core/network/api_client.dart';

final equipmentRepositoryProvider = Provider<EquipmentRepository>((ref) {
  final client = ref.watch(apiClientProvider);
  return EquipmentRepository(client);
});

/// Units this old or older are flagged for a replacement conversation.
const int replacementCandidateAgeYears = 15;

/// Most units one customer view loads (the API's maximum page size).
const int customerEquipmentPageSize = 100;

/// One piece of equipment (AC, furnace, ...) installed at a service address.
///
/// Mirrors the unit fields the equipment endpoints return. `customerId` and
/// `customerName` are deliberately not modelled: no screen needs them.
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
    this.serviceAddressId,
    this.serviceAddressLabel,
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
  final String? serviceAddressId;

  /// The address's label, e.g. "Home".
  final String? serviceAddressLabel;

  /// The install year for display ("2019"), or null when there is no
  /// install date or it is not in the expected `YYYY-MM-DD` shape.
  int? get installYear {
    final date = installDate;
    if (date == null || date.length < 4) return null;
    return int.tryParse(date.substring(0, 4));
  }

  /// Completed years since installation as of [today]'s calendar date, or
  /// null when the install date is missing, unreadable or in the future.
  int? ageInYears(DateTime today) {
    final installed = DateTime.tryParse(installDate ?? '');
    if (installed == null) return null;
    final anniversaryPending =
        today.month < installed.month ||
        (today.month == installed.month && today.day < installed.day);
    final years = today.year - installed.year - (anniversaryPending ? 1 : 0);
    return years < 0 ? null : years;
  }

  /// "Installed 2019 · 7 years old", for the office views.
  String ageDescription(DateTime today) {
    final year = installYear;
    if (year == null) return 'Install date unknown';
    final age = ageInYears(today);
    if (age == null) return 'Installed $year';
    final words = switch (age) {
      0 => 'less than 1 year old',
      1 => '1 year old',
      _ => '$age years old',
    };
    return 'Installed $year · $words';
  }

  bool isReplacementCandidate(DateTime today) {
    final age = ageInYears(today);
    return age != null && age >= replacementCandidateAgeYears;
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
      serviceAddressId: textOrNull('serviceAddressId'),
      serviceAddressLabel: textOrNull('serviceAddressLabel'),
    );
  }
}

/// A customer's units, newest first. [total] exceeds `units.length` when the
/// customer has more than [customerEquipmentPageSize] units.
class CustomerEquipment {
  const CustomerEquipment({required this.units, required this.total});

  final List<Equipment> units;
  final int total;
}

class EquipmentRepository {
  EquipmentRepository(this._client);

  final ApiClient _client;

  /// Units installed at the job's service address
  /// (`GET /jobs/:jobId/equipment`). The API wraps the list as
  /// `{ items, page, pageSize, total }` and caps it at 100 units.
  Future<List<Equipment>> listForJob(String jobId) async =>
      parseJobEquipment(await listForJobJson(jobId));

  /// The server's answer as sent, for the technician read cache.
  Future<Object?> listForJobJson(String jobId) async =>
      _client.get('/api/v1/jobs/$jobId/equipment');

  static List<Equipment> parseJobEquipment(Object? raw) {
    final items = (raw as Map<String, dynamic>)['items'] as List<dynamic>;
    return items
        .map((item) => Equipment.fromJson(item as Map<String, dynamic>))
        .toList();
  }

  /// Every unit on file for a customer, across their addresses
  /// (`GET /equipment?customerId=`).
  Future<CustomerEquipment> listForCustomer(String customerId) async {
    final res = await _client.get(
      '/api/v1/equipment',
      queryParameters: {
        'customerId': customerId,
        'pageSize': '$customerEquipmentPageSize',
      },
    );
    final map = res as Map<String, dynamic>;
    final meta = map['meta'] as Map<String, dynamic>;
    return CustomerEquipment(
      units: (map['items'] as List<dynamic>)
          .map((item) => Equipment.fromJson(item as Map<String, dynamic>))
          .toList(),
      total: meta['total'] as int,
    );
  }

  /// Office create (`POST /equipment`), OWNER/DISPATCHER only. The server
  /// rejects an address that is not [customerId]'s with 422. Blank optional
  /// fields are left out of the body.
  Future<Equipment> createForCustomer(
    String customerId, {
    required String serviceAddressId,
    required String type,
    required String make,
    required String model,
    String? serialNumber,
    String? installDate,
    String? notes,
  }) async {
    String? clean(String? value) {
      final trimmed = value?.trim();
      return (trimmed == null || trimmed.isEmpty) ? null : trimmed;
    }

    final serial = clean(serialNumber);
    final installed = clean(installDate);
    final cleanedNotes = clean(notes);
    final res = await _client.post(
      '/api/v1/equipment',
      body: {
        'customerId': customerId,
        'serviceAddressId': serviceAddressId,
        'type': type.trim(),
        'make': make.trim(),
        'model': model.trim(),
        'serialNumber': ?serial,
        'installDate': ?installed,
        'notes': ?cleanedNotes,
      },
    );
    return Equipment.fromJson(res as Map<String, dynamic>);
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
