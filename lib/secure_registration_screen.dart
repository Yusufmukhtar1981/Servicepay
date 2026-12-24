import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'widgets/servicepay_brand_logo.dart';
import 'package:flutter/services.dart';
import 'package:http/http.dart' as http;
import 'referral_attribution_service.dart';
import 'servicepay_theme.dart';
import 'services/api_service.dart';
import 'login_screen.dart';
import 'widgets/registration_details_fields.dart';

export 'widgets/registration_details_fields.dart'
    show normalizeNigerianPhone, isValidRegistrationEmail;

Map<String, dynamic> buildRegistrationPayload({
  required String fullName,
  required String phone,
  required String email,
  required String password,
  required String confirmPassword,
  required String state,
  required String lga,
  required String transactionPin,
  required String confirmTransactionPin,
  String? referralCode,
}) =>
    <String, dynamic>{
      'fullName': fullName,
      'phone': phone,
      'email': email,
      'password': password,
      'confirmPassword': confirmPassword,
      'registrationMode': 'PASSCODE_V2',
      'transactionPin': transactionPin,
      'confirmTransactionPin': confirmTransactionPin,
      'state': state,
      'lga': lga,
      'acceptTerms': true,
      if (referralCode != null && referralCode.isNotEmpty)
        'referralCode': referralCode,
    };

class SecureRegistrationScreen extends StatefulWidget {
  const SecureRegistrationScreen({
    super.key,
    this.client,
    this.initialReferralCode,
    this.referralService,
  });

  final http.Client? client;
  final String? initialReferralCode;
  final ReferralAttributionService? referralService;

  @override
  State<SecureRegistrationScreen> createState() =>
      _SecureRegistrationScreenState();
}

class _SecureRegistrationScreenState extends State<SecureRegistrationScreen> {
  static const String baseUrl = 'https://api.servicepay.ng/api';

  final _formKey = GlobalKey<FormState>();

  final fullNameController = TextEditingController();
  final phoneController = TextEditingController();
  final emailController = TextEditingController();
  final stateController = TextEditingController();
  final lgaController = TextEditingController();

  final passwordController = TextEditingController();
  final confirmPasswordController = TextEditingController();
  final pinController = TextEditingController();
  final confirmPinController = TextEditingController();

  bool loading = false;
  late final http.Client _client;
  late final bool _ownsClient;
  late final ReferralAttributionService _referralService;
  late final Future<void> _referralInitialization;

  bool acceptTerms = false;
  bool acceptVirtualAccountConsent = false;
  ReferralAttribution? _appliedAttribution;

  static const Map<String, List<String>> nigeriaStateLgas = {
    'Abia': [
      'Aba North',
      'Aba South',
      'Arochukwu',
      'Bende',
      'Ikwuano',
      'Isiala Ngwa North',
      'Isiala Ngwa South',
      'Isuikwuato',
      'Obi Ngwa',
      'Ohafia',
      'Osisioma',
      'Ugwunagbo',
      'Ukwa East',
      'Ukwa West',
      'Umuahia North',
      'Umuahia South',
      'Umu Nneochi'
    ],
    'Adamawa': [
      'Demsa',
      'Fufore',
      'Ganye',
      'Gayuk',
      'Gombi',
      'Grie',
      'Hong',
      'Jada',
      'Lamurde',
      'Madagali',
      'Maiha',
      'Mayo Belwa',
      'Michika',
      'Mubi North',
      'Mubi South',
      'Numan',
      'Shelleng',
      'Song',
      'Toungo',
      'Yola North',
      'Yola South'
    ],
    'Akwa Ibom': [
      'Abak',
      'Eastern Obolo',
      'Eket',
      'Esit Eket',
      'Essien Udim',
      'Etim Ekpo',
      'Etinan',
      'Ibeno',
      'Ibesikpo Asutan',
      'Ibiono-Ibom',
      'Ika',
      'Ikono',
      'Ikot Abasi',
      'Ikot Ekpene',
      'Ini',
      'Itu',
      'Mbo',
      'Mkpat-Enin',
      'Nsit-Atai',
      'Nsit-Ibom',
      'Nsit-Ubium',
      'Obot Akara',
      'Okobo',
      'Onna',
      'Oron',
      'Oruk Anam',
      'Udung-Uko',
      'Ukanafun',
      'Uruan',
      'Urue-Offong/Oruko',
      'Uyo'
    ],
    'Anambra': [
      'Aguata',
      'Anambra East',
      'Anambra West',
      'Anaocha',
      'Awka North',
      'Awka South',
      'Ayamelum',
      'Dunukofia',
      'Ekwusigo',
      'Idemili North',
      'Idemili South',
      'Ihiala',
      'Njikoka',
      'Nnewi North',
      'Nnewi South',
      'Ogbaru',
      'Onitsha North',
      'Onitsha South',
      'Orumba North',
      'Orumba South',
      'Oyi'
    ],
    'Bauchi': [
      'Alkaleri',
      'Bauchi',
      'Bogoro',
      'Damban',
      'Darazo',
      'Dass',
      'Gamawa',
      'Ganjuwa',
      'Giade',
      'Itas/Gadau',
      'Jamaare',
      'Katagum',
      'Kirfi',
      'Misau',
      'Ningi',
      'Shira',
      'Tafawa Balewa',
      'Toro',
      'Warji',
      'Zaki'
    ],
    'Bayelsa': [
      'Brass',
      'Ekeremor',
      'Kolokuma/Opokuma',
      'Nembe',
      'Ogbia',
      'Sagbama',
      'Southern Ijaw',
      'Yenagoa'
    ],
    'Benue': [
      'Ado',
      'Agatu',
      'Apa',
      'Buruku',
      'Gboko',
      'Guma',
      'Gwer East',
      'Gwer West',
      'Katsina-Ala',
      'Konshisha',
      'Kwande',
      'Logo',
      'Makurdi',
      'Obi',
      'Ogbadibo',
      'Ohimini',
      'Oju',
      'Okpokwu',
      'Otukpo',
      'Tarka',
      'Ukum',
      'Ushongo',
      'Vandeikya'
    ],
    'Borno': [
      'Abadam',
      'Askira/Uba',
      'Bama',
      'Bayo',
      'Biu',
      'Chibok',
      'Damboa',
      'Dikwa',
      'Gubio',
      'Guzamala',
      'Gwoza',
      'Hawul',
      'Jere',
      'Kaga',
      'Kala/Balge',
      'Konduga',
      'Kukawa',
      'Kwaya Kusar',
      'Mafa',
      'Magumeri',
      'Maiduguri',
      'Marte',
      'Mobbar',
      'Monguno',
      'Ngala',
      'Nganzai',
      'Shani'
    ],
    'Cross River': [
      'Abi',
      'Akamkpa',
      'Akpabuyo',
      'Bakassi',
      'Bekwarra',
      'Biase',
      'Boki',
      'Calabar Municipal',
      'Calabar South',
      'Etung',
      'Ikom',
      'Obanliku',
      'Obubra',
      'Obudu',
      'Odukpani',
      'Ogoja',
      'Yakurr',
      'Yala'
    ],
    'Delta': [
      'Aniocha North',
      'Aniocha South',
      'Bomadi',
      'Burutu',
      'Ethiope East',
      'Ethiope West',
      'Ika North East',
      'Ika South',
      'Isoko North',
      'Isoko South',
      'Ndokwa East',
      'Ndokwa West',
      'Okpe',
      'Oshimili North',
      'Oshimili South',
      'Patani',
      'Sapele',
      'Udu',
      'Ughelli North',
      'Ughelli South',
      'Ukwuani',
      'Uvwie',
      'Warri North',
      'Warri South',
      'Warri South West'
    ],
    'Ebonyi': [
      'Abakaliki',
      'Afikpo North',
      'Afikpo South',
      'Ebonyi',
      'Ezza North',
      'Ezza South',
      'Ikwo',
      'Ishielu',
      'Ivo',
      'Izzi',
      'Ohaozara',
      'Ohaukwu',
      'Onicha'
    ],
    'Edo': [
      'Akoko-Edo',
      'Egor',
      'Esan Central',
      'Esan North-East',
      'Esan South-East',
      'Esan West',
      'Etsako Central',
      'Etsako East',
      'Etsako West',
      'Igueben',
      'Ikpoba Okha',
      'Orhionmwon',
      'Oredo',
      'Ovia North-East',
      'Ovia South-West',
      'Owan East',
      'Owan West',
      'Uhunmwonde'
    ],
    'Ekiti': [
      'Ado Ekiti',
      'Efon',
      'Ekiti East',
      'Ekiti South-West',
      'Ekiti West',
      'Emure',
      'Gbonyin',
      'Ido Osi',
      'Ijero',
      'Ikere',
      'Ikole',
      'Ilejemeje',
      'Irepodun/Ifelodun',
      'Ise/Orun',
      'Moba',
      'Oye'
    ],
    'Enugu': [
      'Aninri',
      'Awgu',
      'Enugu East',
      'Enugu North',
      'Enugu South',
      'Ezeagu',
      'Igbo Etiti',
      'Igbo Eze North',
      'Igbo Eze South',
      'Isi Uzo',
      'Nkanu East',
      'Nkanu West',
      'Nsukka',
      'Oji River',
      'Udenu',
      'Udi',
      'Uzo-Uwani'
    ],
    'FCT': [
      'Abaji',
      'Abuja Municipal Area Council',
      'Bwari',
      'Gwagwalada',
      'Kuje',
      'Kwali'
    ],
    'Gombe': [
      'Akko',
      'Balanga',
      'Billiri',
      'Dukku',
      'Funakaye',
      'Gombe',
      'Kaltungo',
      'Kwami',
      'Nafada',
      'Shongom',
      'Yamaltu/Deba'
    ],
    'Imo': [
      'Aboh Mbaise',
      'Ahiazu Mbaise',
      'Ehime Mbano',
      'Ezinihitte',
      'Ideato North',
      'Ideato South',
      'Ihitte/Uboma',
      'Ikeduru',
      'Isiala Mbano',
      'Isu',
      'Mbaitoli',
      'Ngor Okpala',
      'Njaba',
      'Nkwerre',
      'Nwangele',
      'Obowo',
      'Oguta',
      'Ohaji/Egbema',
      'Okigwe',
      'Orlu',
      'Orsu',
      'Oru East',
      'Oru West',
      'Owerri Municipal',
      'Owerri North',
      'Owerri West',
      'Unuimo'
    ],
    'Jigawa': [
      'Auyo',
      'Babura',
      'Biriniwa',
      'Birnin Kudu',
      'Buji',
      'Dutse',
      'Gagarawa',
      'Garki',
      'Gumel',
      'Guri',
      'Gwaram',
      'Gwiwa',
      'Hadejia',
      'Jahun',
      'Kafin Hausa',
      'Kaugama',
      'Kazaure',
      'Kiri Kasama',
      'Kiyawa',
      'Maigatari',
      'Malam Madori',
      'Miga',
      'Ringim',
      'Roni',
      'Sule Tankarkar',
      'Taura',
      'Yankwashi'
    ],
    'Kaduna': [
      'Birnin Gwari',
      'Chikun',
      'Giwa',
      'Igabi',
      'Ikara',
      'Jaba',
      'Jema’a',
      'Kachia',
      'Kaduna North',
      'Kaduna South',
      'Kagarko',
      'Kajuru',
      'Kaura',
      'Kauru',
      'Kubau',
      'Kudan',
      'Lere',
      'Makarfi',
      'Sabon Gari',
      'Sanga',
      'Soba',
      'Zangon Kataf',
      'Zaria'
    ],
    'Kano': [
      'Ajingi',
      'Albasu',
      'Bagwai',
      'Bebeji',
      'Bichi',
      'Bunkure',
      'Dala',
      'Dambatta',
      'Dawakin Kudu',
      'Dawakin Tofa',
      'Doguwa',
      'Fagge',
      'Gabasawa',
      'Garko',
      'Garun Mallam',
      'Gaya',
      'Gezawa',
      'Gwale',
      'Gwarzo',
      'Kabo',
      'Kano Municipal',
      'Karaye',
      'Kibiya',
      'Kiru',
      'Kumbotso',
      'Kunchi',
      'Kura',
      'Madobi',
      'Makoda',
      'Minjibir',
      'Nasarawa',
      'Rano',
      'Rimin Gado',
      'Rogo',
      'Shanono',
      'Sumaila',
      'Takai',
      'Tarauni',
      'Tofa',
      'Tsanyawa',
      'Tudun Wada',
      'Ungogo',
      'Warawa',
      'Wudil'
    ],
    'Katsina': [
      'Bakori',
      'Batagarawa',
      'Batsari',
      'Baure',
      'Bindawa',
      'Charanchi',
      'Dandume',
      'Danja',
      'Dan Musa',
      'Daura',
      'Dutsi',
      'Dutsin-Ma',
      'Faskari',
      'Funtua',
      'Ingawa',
      'Jibia',
      'Kafur',
      'Kaita',
      'Kankara',
      'Kankia',
      'Katsina',
      'Kurfi',
      'Kusada',
      'MaiAdua',
      'Malumfashi',
      'Mani',
      'Mashi',
      'Matazu',
      'Musawa',
      'Rimi',
      'Sabuwa',
      'Safana',
      'Sandamu',
      'Zango'
    ],
    'Kebbi': [
      'Aleiro',
      'Arewa Dandi',
      'Argungu',
      'Augie',
      'Bagudo',
      'Birnin Kebbi',
      'Bunza',
      'Dandi',
      'Fakai',
      'Gwandu',
      'Jega',
      'Kalgo',
      'Koko/Besse',
      'Maiyama',
      'Ngaski',
      'Sakaba',
      'Shanga',
      'Suru',
      'Wasagu/Danko',
      'Yauri',
      'Zuru'
    ],
    'Kogi': [
      'Adavi',
      'Ajaokuta',
      'Ankpa',
      'Bassa',
      'Dekina',
      'Ibaji',
      'Idah',
      'Igalamela Odolu',
      'Ijumu',
      'Kabba/Bunu',
      'Kogi',
      'Lokoja',
      'Mopa Muro',
      'Ofu',
      'Ogori/Magongo',
      'Okehi',
      'Okene',
      'Olamaboro',
      'Omala',
      'Yagba East',
      'Yagba West'
    ],
    'Kwara': [
      'Asa',
      'Baruten',
      'Edu',
      'Ekiti',
      'Ifelodun',
      'Ilorin East',
      'Ilorin South',
      'Ilorin West',
      'Irepodun',
      'Isin',
      'Kaiama',
      'Moro',
      'Offa',
      'Oke Ero',
      'Oyun',
      'Pategi'
    ],
    'Lagos': [
      'Agege',
      'Ajeromi-Ifelodun',
      'Alimosho',
      'Amuwo-Odofin',
      'Apapa',
      'Badagry',
      'Epe',
      'Eti-Osa',
      'Ibeju-Lekki',
      'Ifako-Ijaiye',
      'Ikeja',
      'Ikorodu',
      'Kosofe',
      'Lagos Island',
      'Lagos Mainland',
      'Mushin',
      'Ojo',
      'Oshodi-Isolo',
      'Shomolu',
      'Surulere'
    ],
    'Nasarawa': [
      'Akwanga',
      'Awe',
      'Doma',
      'Karu',
      'Keana',
      'Keffi',
      'Kokona',
      'Lafia',
      'Nasarawa',
      'Nasarawa Egon',
      'Obi',
      'Toto',
      'Wamba'
    ],
    'Niger': [
      'Agaie',
      'Agwara',
      'Bida',
      'Borgu',
      'Bosso',
      'Chanchaga',
      'Edati',
      'Gbako',
      'Gurara',
      'Katcha',
      'Kontagora',
      'Lapai',
      'Lavun',
      'Magama',
      'Mariga',
      'Mashegu',
      'Mokwa',
      'Moya',
      'Paikoro',
      'Rafi',
      'Rijau',
      'Shiroro',
      'Suleja',
      'Tafa',
      'Wushishi'
    ],
    'Ogun': [
      'Abeokuta North',
      'Abeokuta South',
      'Ado-Odo/Ota',
      'Ewekoro',
      'Ifo',
      'Ijebu East',
      'Ijebu North',
      'Ijebu North East',
      'Ijebu Ode',
      'Ikenne',
      'Imeko Afon',
      'Ipokia',
      'Obafemi Owode',
      'Odeda',
      'Odogbolu',
      'Ogun Waterside',
      'Remo North',
      'Sagamu',
      'Yewa North',
      'Yewa South'
    ],
    'Ondo': [
      'Akoko North-East',
      'Akoko North-West',
      'Akoko South-East',
      'Akoko South-West',
      'Akure North',
      'Akure South',
      'Ese Odo',
      'Idanre',
      'Ifedore',
      'Ilaje',
      'Ile Oluji/Okeigbo',
      'Irele',
      'Odigbo',
      'Okitipupa',
      'Ondo East',
      'Ondo West',
      'Ose',
      'Owo'
    ],
    'Osun': [
      'Atakunmosa East',
      'Atakunmosa West',
      'Aiyedaade',
      'Aiyedire',
      'Boluwaduro',
      'Boripe',
      'Ede North',
      'Ede South',
      'Egbedore',
      'Ejigbo',
      'Ife Central',
      'Ife East',
      'Ife North',
      'Ife South',
      'Ifedayo',
      'Ifelodun',
      'Ila',
      'Ilesa East',
      'Ilesa West',
      'Irepodun',
      'Irewole',
      'Isokan',
      'Iwo',
      'Obokun',
      'Odo Otin',
      'Ola Oluwa',
      'Olorunda',
      'Oriade',
      'Orolu',
      'Osogbo'
    ],
    'Oyo': [
      'Afijio',
      'Akinyele',
      'Atiba',
      'Atisbo',
      'Egbeda',
      'Ibadan North',
      'Ibadan North-East',
      'Ibadan North-West',
      'Ibadan South-East',
      'Ibadan South-West',
      'Ibarapa Central',
      'Ibarapa East',
      'Ibarapa North',
      'Ido',
      'Irepo',
      'Iseyin',
      'Itesiwaju',
      'Iwajowa',
      'Kajola',
      'Lagelu',
      'Ogbomosho North',
      'Ogbomosho South',
      'Ogo Oluwa',
      'Olorunsogo',
      'Oluyole',
      'Ona Ara',
      'Orelope',
      'Ori Ire',
      'Oyo East',
      'Oyo West',
      'Saki East',
      'Saki West',
      'Surulere'
    ],
    'Plateau': [
      'Barkin Ladi',
      'Bassa',
      'Bokkos',
      'Jos East',
      'Jos North',
      'Jos South',
      'Kanam',
      'Kanke',
      'Langtang North',
      'Langtang South',
      'Mangu',
      'Mikang',
      'Pankshin',
      'Qua’an Pan',
      'Riyom',
      'Shendam',
      'Wase'
    ],
    'Rivers': [
      'Abua/Odual',
      'Ahoada East',
      'Ahoada West',
      'Akuku-Toru',
      'Andoni',
      'Asari-Toru',
      'Bonny',
      'Degema',
      'Eleme',
      'Emohua',
      'Etche',
      'Gokana',
      'Ikwerre',
      'Khana',
      'Obio/Akpor',
      'Ogba/Egbema/Ndoni',
      'Ogu/Bolo',
      'Okrika',
      'Omuma',
      'Opobo/Nkoro',
      'Oyigbo',
      'Port Harcourt',
      'Tai'
    ],
    'Sokoto': [
      'Binji',
      'Bodinga',
      'Dange Shuni',
      'Gada',
      'Goronyo',
      'Gudu',
      'Gwadabawa',
      'Illela',
      'Isa',
      'Kebbe',
      'Kware',
      'Rabah',
      'Sabon Birni',
      'Shagari',
      'Silame',
      'Sokoto North',
      'Sokoto South',
      'Tambuwal',
      'Tangaza',
      'Tureta',
      'Wamako',
      'Wurno',
      'Yabo'
    ],
    'Taraba': [
      'Ardo Kola',
      'Bali',
      'Donga',
      'Gashaka',
      'Gassol',
      'Ibi',
      'Jalingo',
      'Karim Lamido',
      'Kumi',
      'Lau',
      'Sardauna',
      'Takum',
      'Ussa',
      'Wukari',
      'Yorro',
      'Zing'
    ],
    'Yobe': [
      'Bade',
      'Bursari',
      'Damaturu',
      'Fika',
      'Fune',
      'Geidam',
      'Gujba',
      'Gulani',
      'Jakusko',
      'Karasuwa',
      'Machina',
      'Nangere',
      'Nguru',
      'Potiskum',
      'Tarmuwa',
      'Yunusari',
      'Yusufari'
    ],
    'Zamfara': [
      'Anka',
      'Bakura',
      'Birnin Magaji/Kiyaw',
      'Bukkuyum',
      'Bungudu',
      'Gummi',
      'Gusau',
      'Kaura Namoda',
      'Maradun',
      'Maru',
      'Shinkafi',
      'Talata Mafara',
      'Chafe',
      'Zurmi'
    ],
  };

  final Color servicePayGreen = ServicePayColors.brand;

  @override
  void initState() {
    super.initState();
    _ownsClient = widget.client == null;
    _client = widget.client ?? http.Client();
    _referralService = widget.referralService ??
        ReferralAttributionService(
          client: _client,
        );
    _referralInitialization = _initializeReferralAttribution();
  }

  Future<void> _initializeReferralAttribution() async {
    final rawCode = widget.initialReferralCode;
    ReferralAttribution? attribution;

    if (rawCode != null && rawCode.trim().isNotEmpty) {
      // A link code takes precedence for this registration visit. Invalid
      // links deliberately do not restore an unrelated pending attribution.
      attribution = await _referralService.captureAndPersist(rawCode);
    } else {
      attribution = await _referralService.restore();
    }

    if (!mounted || attribution == null) return;
    setState(() {
      _appliedAttribution = attribution;
    });
  }

  @override
  void dispose() {
    for (final c in [
      fullNameController,
      phoneController,
      emailController,
      stateController,
      lgaController,
      passwordController,
      confirmPasswordController,
      pinController,
      confirmPinController,
    ]) {
      c.dispose();
    }
    if (widget.referralService == null) _referralService.dispose();
    if (_ownsClient) _client.close();

    super.dispose();
  }

  void showMessage(String message, {bool error = true}) {
    if (!mounted) return;

    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(content: Text(message)),
    );
  }

  // ---- Field validators (inline, shown under each field) ----

  String? _validateState(String? v) =>
      (v ?? '').isEmpty ? 'Select your state.' : null;

  String? _validateLga(String? v) =>
      (v ?? '').isEmpty ? 'Select your LGA.' : null;

  bool _validateAll() {
    final fieldsValid = _formKey.currentState?.validate() ?? false;
    if (!fieldsValid) {
      showMessage('Please correct the highlighted fields.');
      return false;
    }
    if (!acceptTerms) {
      showMessage('Please accept the Terms and Privacy Policy.');
      return false;
    }
    return true;
  }

  Future<void> register() async {
    if (loading) return;
    FocusScope.of(context).unfocus();
    if (!_validateAll()) return;

    setState(() => loading = true);

    try {
      await _referralInitialization;
      final referralCode = _appliedAttribution?.code;

      final payload = <String, dynamic>{
        ...buildRegistrationPayload(
          fullName: fullNameController.text.trim(),
          phone: normalizeNigerianPhone(phoneController.text)!,
          email: emailController.text.trim().toLowerCase(),
          password: passwordController.text,
          confirmPassword: confirmPasswordController.text,
          transactionPin: pinController.text,
          confirmTransactionPin: confirmPinController.text,
          state: stateController.text.trim(),
          lga: lgaController.text.trim(),
          referralCode: referralCode,
        ),
        'virtualAccountConsentAccepted': acceptVirtualAccountConsent,
      };

      final response = await _client
          .post(
            Uri.parse('$baseUrl/auth/register'),
            headers: {'Content-Type': 'application/json'},
            body: jsonEncode(payload),
          )
          .timeout(const Duration(seconds: 30));

      dynamic data;

      try {
        data = jsonDecode(response.body);
      } catch (_) {
        data = null;
      }

      if (response.statusCode >= 200 &&
          response.statusCode < 300 &&
          data is Map &&
          data['success'] == true) {
        for (final controller in [
          passwordController,
          confirmPasswordController,
          pinController,
          confirmPinController,
        ]) {
          controller.clear();
        }
        await _referralService.clearPending();
        if (!mounted) return;

        await showDialog<void>(
          context: context,
          barrierDismissible: false,
          builder: (dialogContext) => AlertDialog(
            title: const Text('Account Created'),
            content: const Text(
              'Your ServicePay account has been created successfully. '
              'Sign in with your email or phone number and your passcode. '
              'Use your 4-digit transaction PIN to approve payments.',
            ),
            actions: [
              TextButton(
                onPressed: () => Navigator.pop(dialogContext),
                child: const Text('Continue'),
              ),
            ],
          ),
        );

        if (!mounted) return;
        if (Navigator.of(context).canPop()) {
          Navigator.of(context).pop();
        } else {
          Navigator.of(context).pushReplacement(
            MaterialPageRoute<void>(builder: (_) => const LoginScreen()),
          );
        }
        return;
      }

      showMessage(
        data is Map && data['message'] != null
            ? data['message'].toString()
            : 'Unable to create account. Please try again.',
      );
    } catch (error) {
      showMessage(ApiService.formatNetworkError(error));
    } finally {
      if (mounted) setState(() => loading = false);
    }
  }

  Widget sectionLabel(String text) => Padding(
        padding: const EdgeInsets.only(top: 6, bottom: 12),
        child: Text(
          text.toUpperCase(),
          style: const TextStyle(
            color: ServicePayColors.accent,
            fontSize: 12,
            fontWeight: FontWeight.w800,
            letterSpacing: 1.1,
          ),
        ),
      );

  Widget referralSection() {
    if (_appliedAttribution != null) {
      return Container(
        padding: const EdgeInsets.all(14),
        margin: const EdgeInsets.only(bottom: 14),
        decoration: BoxDecoration(
          color: servicePayGreen.withValues(alpha: 0.08),
          borderRadius: BorderRadius.circular(12),
          border: Border.all(color: servicePayGreen.withValues(alpha: 0.25)),
        ),
        child: Row(
          children: [
            Icon(Icons.verified_rounded, color: servicePayGreen),
            const SizedBox(width: 10),
            Expanded(
              child: Text(
                _appliedAttribution!.firstName == null
                    ? 'Referred by Servicepay customer\n'
                        '${_appliedAttribution!.code} Applied'
                    : 'Referred by ${_appliedAttribution!.firstName}\n'
                        '${_appliedAttribution!.code} Applied',
                style: const TextStyle(
                  fontWeight: FontWeight.w700,
                  height: 1.45,
                ),
              ),
            ),
          ],
        ),
      );
    }
    return const SizedBox.shrink();
  }

  Widget registrationForm() {
    final selectedState = stateController.text.trim();
    final lgas = nigeriaStateLgas[selectedState] ?? const <String>[];
    final digits = [FilteringTextInputFormatter.digitsOnly];

    return SingleChildScrollView(
      key: const Key('registration-scroll'),
      padding: const EdgeInsets.fromLTRB(20, 16, 20, 24),
      // Keep all FormFields registered while scrolling. A lazy list can
      // dispose off-screen validators before Create Account is pressed.
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          const Align(
            alignment: Alignment.centerLeft,
            child: ServicePayBrandLogo(size: 52, decorative: true),
          ),
          const SizedBox(height: 12),
          const Text(
            'Create your account',
            style: TextStyle(fontSize: 24, fontWeight: FontWeight.w800),
          ),
          const SizedBox(height: 6),
          Text(
            'Create a 6-digit passcode to secure your account.',
            style: Theme.of(context).textTheme.bodyMedium,
          ),
          const SizedBox(height: 20),
          // 1-3. Shared Full Name, Phone Number, Email
          FullNameField(
              key: const Key('reg-fullName'), controller: fullNameController),
          NigerianPhoneField(
              key: const Key('reg-phone'), controller: phoneController),
          EmailField(key: const Key('reg-email'), controller: emailController),
          // 4. State
          Padding(
            padding: const EdgeInsets.only(bottom: 14),
            child: DropdownButtonFormField<String>(
              key: const Key('reg-state'),
              value: nigeriaStateLgas.containsKey(selectedState)
                  ? selectedState
                  : null,
              isExpanded: true,
              decoration: const InputDecoration(labelText: 'State'),
              autovalidateMode: AutovalidateMode.onUserInteraction,
              hint: const Text('Select State'),
              validator: _validateState,
              items: nigeriaStateLgas.keys
                  .map(
                      (s) => DropdownMenuItem<String>(value: s, child: Text(s)))
                  .toList(),
              onChanged: loading
                  ? null
                  : (value) => setState(() {
                        stateController.text = value ?? '';
                        lgaController.clear();
                      }),
            ),
          ),
          // 5. LGA (keyed by state so it fully resets when state changes)
          Padding(
            padding: const EdgeInsets.only(bottom: 14),
            child: DropdownButtonFormField<String>(
              key: ValueKey('reg-lga-$selectedState'),
              value: lgas.contains(lgaController.text.trim())
                  ? lgaController.text.trim()
                  : null,
              isExpanded: true,
              decoration: const InputDecoration(labelText: 'LGA'),
              autovalidateMode: AutovalidateMode.onUserInteraction,
              hint: Text(selectedState.isEmpty
                  ? 'Select State first'
                  : 'Select Local Government'),
              validator: _validateLga,
              items: lgas
                  .map(
                      (l) => DropdownMenuItem<String>(value: l, child: Text(l)))
                  .toList(),
              onChanged: selectedState.isEmpty || loading
                  ? null
                  : (value) => setState(() => lgaController.text = value ?? ''),
            ),
          ),
          // The account passcode (sign-in) is separate from the transaction PIN.
          SecretTextField(
            key: const Key('reg-password'),
            controller: passwordController,
            label: 'Password / Passcode',
            secretName: 'passcode',
            toggleKeyName: 'password',
            keyboardType: TextInputType.number,
            inputFormatters: digits,
            validator: RegistrationValidators.passcode,
            enabled: !loading,
          ),
          SecretTextField(
            key: const Key('reg-confirmPassword'),
            controller: confirmPasswordController,
            label: 'Confirm Password / Passcode',
            secretName: 'passcode confirmation',
            toggleKeyName: 'confirmPassword',
            keyboardType: TextInputType.number,
            inputFormatters: digits,
            validator: RegistrationValidators.matches(
                passwordController, 'Passcodes do not match.'),
            enabled: !loading,
          ),
          SecretTextField(
            key: const Key('reg-pin'),
            controller: pinController,
            label: 'Transaction PIN (4 digits)',
            secretName: 'transaction PIN',
            toggleKeyName: 'pin',
            keyboardType: TextInputType.number,
            maxLength: 4,
            inputFormatters: digits,
            validator: RegistrationValidators.transactionPin,
            enabled: !loading,
          ),
          SecretTextField(
            key: const Key('reg-confirmPin'),
            controller: confirmPinController,
            label: 'Confirm Transaction PIN',
            secretName: 'transaction PIN confirmation',
            toggleKeyName: 'confirmPin',
            keyboardType: TextInputType.number,
            maxLength: 4,
            inputFormatters: digits,
            validator: RegistrationValidators.matches(
                pinController, 'Transaction PINs do not match.'),
            enabled: !loading,
          ),
          referralSection(),
          CheckboxListTile(
            key: const Key('reg-terms'),
            contentPadding: EdgeInsets.zero,
            value: acceptTerms,
            onChanged: (value) => setState(() => acceptTerms = value ?? false),
            title: const Text(
              'I accept the ServicePay Terms & Conditions '
              'and Privacy Policy.',
            ),
            controlAffinity: ListTileControlAffinity.leading,
          ),
          CheckboxListTile(
            key: const Key('reg-va-consent'),
            contentPadding: EdgeInsets.zero,
            value: acceptVirtualAccountConsent,
            onChanged: (value) =>
                setState(() => acceptVirtualAccountConsent = value ?? false),
            title: const Text(
              'Authorize ServicePay to automatically generate my dedicated bank transfer virtual accounts (Paystack Wema Bank & SecureWaveNG) for instant wallet funding.',
              style: TextStyle(fontSize: 13.5),
            ),
            controlAffinity: ListTileControlAffinity.leading,
          ),
          const SizedBox(height: 16),
          SizedBox(
            width: double.infinity,
            height: 52,
            child: FilledButton(
              key: const Key('reg-submit'),
              style: FilledButton.styleFrom(
                backgroundColor: ServicePayColors.accent,
                foregroundColor: ServicePayColors.onAccent,
              ),
              onPressed: loading ? null : register,
              child: loading
                  ? const SizedBox(
                      height: 22,
                      width: 22,
                      child: CircularProgressIndicator(
                        strokeWidth: 2,
                        color: ServicePayColors.onAccent,
                      ),
                    )
                  : const Text('Create Account'),
            ),
          ),
        ],
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(
        leading: IconButton(
          onPressed: loading ? null : () => Navigator.maybePop(context),
          icon: const Icon(Icons.arrow_back),
        ),
        title: const Text('Create ServicePay Account'),
      ),
      body: SafeArea(
        child: AutofillGroup(
          child: Form(
            key: _formKey,
            child: registrationForm(),
          ),
        ),
      ),
    );
  }
}
